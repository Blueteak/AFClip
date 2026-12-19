// Persistent native Windows GPU compositor & encoder:
// MediaFoundation D3D11VA (NVDEC) -> VRAM NV12 -> HLSL Compositor -> D3D11 BT.709 NV12 -> Async Ring-Buffered NVENC.
// Protocol (stdin line -> stdout JSON line):
//   ping
//   render "<plan-file-path>"
//   quit
#include <windows.h>
#include <d3d11_1.h>
#include <d3d10.h>
#include <dxgi1_2.h>
#include <d3dcompiler.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

#include "nvEncodeAPI.h"

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

static double msSince(Clock::time_point t) {
  return std::chrono::duration<double, std::milli>(Clock::now() - t).count();
}

static void checkHr(HRESULT value, const char* action) {
  if (FAILED(value)) {
    std::ostringstream s;
    s << action << " HRESULT 0x" << std::hex << unsigned(value);
    throw std::runtime_error(s.str());
  }
}

static std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return L"";
  int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
  if (len <= 0) throw std::runtime_error("UTF-8 conversion failed");
  std::wstring out(len, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &out[0], len);
  return out;
}

static std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c < 0x20) continue;
    else out += static_cast<char>(c);
  }
  return out;
}

// Full-screen triangle vertex shader + BT.709 NV12 -> RGB transformed layer pixel shader.
static const char* kShaderSource = R"HLSL(
struct VSOut {
  float4 pos : SV_POSITION;
  float2 uv  : TEXCOORD0;
};

VSOut VSMain(uint id : SV_VertexID) {
  VSOut o;
  float2 p = float2((id << 1) & 2, id & 2);
  o.pos = float4(p * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
  o.uv = p;
  return o;
}

cbuffer LayerCB : register(b0) {
  float2 logicalSize;
  float2 srcSize;
  float2 texSize;
  float2 translatePx;
  float  scaleVal;
  float  cosRot;
  float  sinRot;
  float  fitFill;
  float  zoomVal;
  float  cropX;
  float  cropY;
  float  opacity;
};

Texture2D<float>  texY  : register(t0);
Texture2D<float2> texUV : register(t1);
Texture2D<float4> texOv : register(t2);
SamplerState      samp  : register(s0);

float4 PSMain(VSOut inp) : SV_TARGET {
  float2 lpos = inp.uv * logicalSize;
  float2 d = lpos - (logicalSize * 0.5 + translatePx);
  float2 r = float2(d.x * cosRot + d.y * sinRot, -d.x * sinRot + d.y * cosRot);
  float2 s = r / max(scaleVal, 1e-6);

  float fitBase = (fitFill > 0.5)
    ? max(logicalSize.x / srcSize.x, logicalSize.y / srcSize.y)
    : min(logicalSize.x / srcSize.x, logicalSize.y / srcSize.y);
  float fit = fitBase * max(zoomVal, 1e-6);

  float cw = min(srcSize.x, logicalSize.x / fit);
  float ch = min(srcSize.y, logicalSize.y / fit);
  float cropLeft = clamp(cropX * srcSize.x - cw * 0.5, 0.0, srcSize.x - cw);
  float cropTop  = clamp(cropY * srcSize.y - ch * 0.5, 0.0, srcSize.y - ch);

  float2 srcPx = s / fit + float2(cropLeft + cw * 0.5, cropTop + ch * 0.5);
  if (srcPx.x < cropLeft || srcPx.x > cropLeft + cw || srcPx.y < cropTop || srcPx.y > cropTop + ch) {
    discard;
  }

  // Clamp sample coordinates inside the valid source region to avoid sampling 16px decoder padding.
  float2 clamped = clamp(srcPx, float2(0.5, 0.5), srcSize - float2(0.5, 0.5));
  float2 uv = clamped / texSize;

  float  yRaw  = texY.Sample(samp, uv);
  float2 uvRaw = texUV.Sample(samp, uv);

  // Limited-range BT.709 YCbCr -> full-range sRGB
  float Y = (yRaw - 16.0 / 255.0) * (255.0 / 219.0);
  float U = (uvRaw.x - 128.0 / 255.0) * (255.0 / 224.0);
  float V = (uvRaw.y - 128.0 / 255.0) * (255.0 / 224.0);

  float3 rgb;
  rgb.r = saturate(Y + 1.5748 * V);
  rgb.g = saturate(Y - 0.187324 * U - 0.468124 * V);
  rgb.b = saturate(Y + 1.8556 * U);
  return float4(rgb, opacity);
}

float4 PSOverlay(VSOut inp) : SV_TARGET {
  float2 uv = float2(inp.uv.x, inp.uv.y * scaleVal);
  float4 c = texOv.Sample(samp, uv);
  // fitFill > 0.5 signals premultiplied alpha; otherwise straight alpha.
  if (fitFill > 0.5) {
    return float4(c.rgb * opacity, c.a * opacity);
  }
  return float4(c.rgb, c.a * opacity);
}
)HLSL";

struct alignas(16) LayerCB {
  float logicalW, logicalH;
  float srcW, srcH;
  float texW, texH;
  float tx, ty;
  float scaleVal, cosRot, sinRot, fitFill;
  float zoomVal, cropX, cropY, opacity;
};

struct SourceSpec {
  int id = 0;
  unsigned width = 0, height = 0;
  double startTime = 0.0;
  std::string file;
};

struct OverlaySpec {
  int id = 0;
  unsigned width = 0, height = 0;
  uint64_t offset = 0;
  int isBgra = 0;
  int premultiplied = 0;
};

struct LayerSpec {
  bool isOverlay = false;
  int sourceId = 0;
  double targetPts = 0.0;
  float x = 0, y = 0, scale = 1, rotDeg = 0;
  int fitFill = 0;
  float zoom = 1, cropX = 0.5f, cropY = 0.5f, opacity = 1;
  int additive = 0;
};

struct FrameSpec {
  std::vector<LayerSpec> layers;
};

struct RenderPlan {
  unsigned outW = 0, outH = 0, logicalW = 0, logicalH = 0;
  unsigned fpsNum = 30, fpsDen = 1, qp = 16;
  std::string preset = "p4";
  std::string output;
  std::string overlayPack;
  std::unordered_map<int, SourceSpec> sources;
  std::unordered_map<int, OverlaySpec> overlays;
  std::vector<FrameSpec> frames;
};

static RenderPlan loadPlan(const std::string& filePath) {
  std::ifstream in(utf8ToWide(filePath));
  if (!in) throw std::runtime_error("Cannot open render plan: " + filePath);
  RenderPlan plan;
  std::string line;
  while (std::getline(in, line)) {
    if (line.empty()) continue;
    std::istringstream ss(line);
    std::string op;
    ss >> op;
    if (op == "HEADER") {
      ss >> plan.outW >> plan.outH >> plan.logicalW >> plan.logicalH
         >> plan.fpsNum >> plan.fpsDen >> plan.qp >> plan.preset >> std::quoted(plan.output);
      if (!ss) throw std::runtime_error("Malformed HEADER in render plan");
    } else if (op == "SOURCE") {
      SourceSpec s;
      ss >> s.id >> s.width >> s.height >> s.startTime >> std::quoted(s.file);
      if (!ss) throw std::runtime_error("Malformed SOURCE in render plan");
      plan.sources[s.id] = std::move(s);
    } else if (op == "OVERLAY_PACK") {
      ss >> std::quoted(plan.overlayPack);
      if (!ss) throw std::runtime_error("Malformed OVERLAY_PACK in render plan");
    } else if (op == "OVERLAY") {
      OverlaySpec o;
      ss >> o.id >> o.width >> o.height >> o.offset >> o.isBgra >> o.premultiplied;
      if (!ss) throw std::runtime_error("Malformed OVERLAY in render plan");
      plan.overlays[o.id] = o;
    } else if (op == "FRAME") {
      size_t count = 0;
      ss >> count;
      FrameSpec f;
      f.layers.reserve(count);
      plan.frames.push_back(std::move(f));
    } else if (op == "LAYER") {
      if (plan.frames.empty()) throw std::runtime_error("LAYER before FRAME");
      LayerSpec l;
      l.isOverlay = false;
      ss >> l.sourceId >> l.targetPts >> l.x >> l.y >> l.scale >> l.rotDeg
         >> l.fitFill >> l.zoom >> l.cropX >> l.cropY >> l.opacity >> l.additive;
      if (!ss) throw std::runtime_error("Malformed LAYER in render plan");
      plan.frames.back().layers.push_back(l);
    } else if (op == "OVERLAY_LAYER") {
      if (plan.frames.empty()) throw std::runtime_error("OVERLAY_LAYER before FRAME");
      LayerSpec l;
      l.isOverlay = true;
      ss >> l.sourceId >> l.opacity;
      if (!ss) throw std::runtime_error("Malformed OVERLAY_LAYER in render plan");
      plan.frames.back().layers.push_back(l);
    } else if (op == "END") {
      break;
    }
  }
  return plan;
}

// Per-source MediaFoundation hardware NVDEC decoder outputting a reusable single-slice VRAM NV12 texture.
struct VideoSource {
  ComPtr<IMFSourceReader> reader;
  ComPtr<ID3D11Texture2D> nv12Tex;
  ComPtr<ID3D11ShaderResourceView> srvY, srvUV;
  unsigned texW = 0, texH = 0;
  unsigned srcW = 0, srcH = 0;
  double firstPtsOffset = 0.0;
  double currentPts = -1e9;
  bool hasFrame = false;
  bool eof = false;

  void open(const SourceSpec& spec, ID3D11Device* device, IMFDXGIDeviceManager* dxgiManager, ID3D11DeviceContext* ctx) {
    srcW = spec.width;
    srcH = spec.height;

    ComPtr<IMFAttributes> attrs;
    checkHr(MFCreateAttributes(&attrs, 4), "MFCreateAttributes");
    checkHr(attrs->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, dxgiManager), "Set D3D manager");
    checkHr(attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE), "Enable HW transforms");
    checkHr(attrs->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, FALSE), "Disable AVP");
    checkHr(attrs->SetUINT32(MF_LOW_LATENCY, TRUE), "Low latency");

    checkHr(MFCreateSourceReaderFromURL(utf8ToWide(spec.file).c_str(), attrs.Get(), &reader), "Open source video");
    checkHr(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE), "Deselect all streams");
    checkHr(reader->SetStreamSelection(MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE), "Select video stream");

    ComPtr<IMFMediaType> outType;
    checkHr(MFCreateMediaType(&outType), "Create NV12 media type");
    checkHr(outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "Set video major type");
    checkHr(outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), "Set NV12 subtype");
    checkHr(reader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, outType.Get()), "Set NV12 output");

    // Read frame 0 to capture any container B-frame/edit-list PTS offset so
    // MediaFoundation timestamps align 1:1 with AFClip's 0-based frame index.
    while (!eof) {
      DWORD streamIdx = 0, flags = 0;
      LONGLONG llTime = 0;
      ComPtr<IMFSample> sample;
      checkHr(reader->ReadSample(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &streamIdx, &flags, &llTime, &sample), "ReadSample(0)");
      if (flags & MF_SOURCE_READERF_ENDOFSTREAM) { eof = true; break; }
      if (!sample) continue;
      firstPtsOffset = static_cast<double>(llTime) * 1e-7;
      copySampleToTexture(sample.Get(), device, ctx);
      currentPts = 0.0;
      hasFrame = true;
      break;
    }
  }

  void ensureTexture(ID3D11Device* device, unsigned w, unsigned h) {
    if (nv12Tex && texW == w && texH == h) return;
    nv12Tex.Reset(); srvY.Reset(); srvUV.Reset();
    texW = w; texH = h;
    D3D11_TEXTURE2D_DESC desc = {};
    desc.Width = w; desc.Height = h; desc.MipLevels = 1; desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_NV12;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    checkHr(device->CreateTexture2D(&desc, nullptr, &nv12Tex), "Create NV12 SRV texture");

    D3D11_SHADER_RESOURCE_VIEW_DESC yDesc = {};
    yDesc.Format = DXGI_FORMAT_R8_UNORM;
    yDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    yDesc.Texture2D.MipLevels = 1;
    checkHr(device->CreateShaderResourceView(nv12Tex.Get(), &yDesc, &srvY), "Create Y SRV");

    D3D11_SHADER_RESOURCE_VIEW_DESC uvDesc = {};
    uvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
    uvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    uvDesc.Texture2D.MipLevels = 1;
    checkHr(device->CreateShaderResourceView(nv12Tex.Get(), &uvDesc, &srvUV), "Create UV SRV");
  }

  void copySampleToTexture(IMFSample* sample, ID3D11Device* device, ID3D11DeviceContext* ctx) {
    ComPtr<IMFMediaBuffer> buf;
    checkHr(sample->GetBufferByIndex(0, &buf), "Get sample buffer");
    ComPtr<IMFDXGIBuffer> dxgiBuf;
    if (SUCCEEDED(buf.As(&dxgiBuf))) {
      ComPtr<ID3D11Texture2D> srcTex;
      UINT subIdx = 0;
      checkHr(dxgiBuf->GetResource(IID_PPV_ARGS(&srcTex)), "Get DXGI texture");
      checkHr(dxgiBuf->GetSubresourceIndex(&subIdx), "Get subresource index");
      D3D11_TEXTURE2D_DESC sdesc = {};
      srcTex->GetDesc(&sdesc);
      ensureTexture(device, sdesc.Width, sdesc.Height);
      ctx->CopySubresourceRegion(nv12Tex.Get(), 0, 0, 0, 0, srcTex.Get(), subIdx, nullptr);
      return;
    }
    // Software MFT fallback if DXGI buffer is absent.
    ComPtr<IMF2DBuffer> buf2d;
    BYTE* data = nullptr;
    LONG pitch = 0;
    DWORD maxLen = 0, curLen = 0;
    ensureTexture(device, srcW, srcH);
    if (SUCCEEDED(buf.As(&buf2d))) {
      checkHr(buf2d->Lock2D(&data, &pitch), "Lock2D");
      ctx->UpdateSubresource(nv12Tex.Get(), 0, nullptr, data, static_cast<UINT>(pitch), 0);
      buf2d->Unlock2D();
    } else {
      checkHr(buf->Lock(&data, &maxLen, &curLen), "Lock buffer");
      ctx->UpdateSubresource(nv12Tex.Get(), 0, nullptr, data, srcW, 0);
      buf->Unlock();
    }
  }

  void seekTo(double targetPts) {
    PROPVARIANT var;
    PropVariantInit(&var);
    var.vt = VT_I8;
    double seekSec = std::max(0.0, targetPts + firstPtsOffset - 0.05);
    var.hVal.QuadPart = static_cast<LONGLONG>(std::llround(seekSec * 1e7));
    checkHr(reader->SetCurrentPosition(GUID_NULL, var), "Seek source reader");
    PropVariantClear(&var);
    currentPts = -1e9;
    hasFrame = false;
    eof = false;
  }

  void decodeTo(double targetPts, ID3D11Device* device, ID3D11DeviceContext* ctx) {
    // Reuse already-resident VRAM frame when VFR/slow-mo/hold requests the same PTS.
    if (hasFrame && std::abs(currentPts - targetPts) <= 0.0004) return;
    if (!hasFrame || targetPts < currentPts - 0.0004 || targetPts - currentPts > 2.5) {
      seekTo(targetPts);
    }
    ComPtr<IMFSample> bestSample;
    double bestPts = currentPts;
    while (!eof) {
      DWORD streamIdx = 0, flags = 0;
      LONGLONG llTime = 0;
      ComPtr<IMFSample> sample;
      checkHr(reader->ReadSample(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &streamIdx, &flags, &llTime, &sample), "ReadSample");
      if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
        eof = true;
        break;
      }
      if (!sample) continue;
      double pts = static_cast<double>(llTime) * 1e-7 - firstPtsOffset;
      bestSample = sample;
      bestPts = pts;
      if (pts >= targetPts - 0.0004) {
        break;
      }
    }
    if (bestSample) {
      copySampleToTexture(bestSample.Get(), device, ctx);
      currentPts = bestPts;
      hasFrame = true;
    } else if (!hasFrame) {
      throw std::runtime_error("Decoder returned no frame for requested timestamp");
    }
  }
};

static constexpr unsigned kRingSize = 4;

struct GpuCompositorDaemon {
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;
  ComPtr<ID3D11VideoDevice> videoDevice;
  ComPtr<ID3D11VideoContext> videoContext;
  ComPtr<IMFDXGIDeviceManager> dxgiManager;
  UINT resetToken = 0;

  // Compiled HLSL pipeline (created once at daemon boot)
  ComPtr<ID3D11VertexShader> vs;
  ComPtr<ID3D11PixelShader> ps, psOverlay;
  ComPtr<ID3D11Buffer> cb;
  ComPtr<ID3D11SamplerState> sampler;
  ComPtr<ID3D11BlendState> blendAlpha, blendAdd, blendPremul;
  ComPtr<ID3D11RasterizerState> rasterizer;

  // Reusable overlay upload textures (one BGRA, one RGBA)
  unsigned ovTexW = 0, ovTexH = 0;
  ComPtr<ID3D11Texture2D> ovTexBgra, ovTexRgba;
  ComPtr<ID3D11ShaderResourceView> ovSrvBgra, ovSrvRgba;

  // Resolution-dependent render target & NV12 ring buffer (cached across warm jobs of same size)
  unsigned cachedW = 0, cachedH = 0;
  ComPtr<ID3D11Texture2D> rtTex;
  ComPtr<ID3D11RenderTargetView> rtv;
  ComPtr<ID3D11VideoProcessorEnumerator> vpEnum;
  ComPtr<ID3D11VideoProcessor> vp;
  ComPtr<ID3D11VideoProcessorInputView> vpInput;
  ComPtr<ID3D11Texture2D> nv12Ring[kRingSize];
  ComPtr<ID3D11VideoProcessorOutputView> vpOut[kRingSize];

  // Device1 for OpenSharedResource1 (zero-copy shared D3D11 texture from Electron)
  ComPtr<ID3D11Device1> device1;
  ComPtr<ID3D11Texture2D> tokenPixel;

  // NVENC API
  HMODULE nvLibrary = nullptr;
  NV_ENCODE_API_FUNCTION_LIST nvApi = { NV_ENCODE_API_FUNCTION_LIST_VER };

  static void checkNv(NVENCSTATUS st, const char* action) {
    if (st != NV_ENC_SUCCESS) {
      throw std::runtime_error(std::string(action) + " NVENC status " + std::to_string(st));
    }
  }

  GpuCompositorDaemon() {
    checkHr(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
    checkHr(MFStartup(MF_VERSION), "MFStartup");

    ComPtr<IDXGIFactory1> factory;
    checkHr(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "DXGI factory");
    ComPtr<IDXGIAdapter1> adapter;
    for (unsigned i = 0;; ++i) {
      ComPtr<IDXGIAdapter1> cand;
      if (factory->EnumAdapters1(i, &cand) == DXGI_ERROR_NOT_FOUND) break;
      DXGI_ADAPTER_DESC1 desc;
      cand->GetDesc1(&desc);
      if (desc.VendorId == 0x10de && !(desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
        adapter = cand;
        break;
      }
    }
    if (!adapter) throw std::runtime_error("NVIDIA D3D11 adapter is required");

    checkHr(D3D11CreateDevice(
      adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
      D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
      nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context), "D3D11CreateDevice");

    ComPtr<ID3D10Multithread> mt;
    checkHr(device.As(&mt), "ID3D10Multithread");
    mt->SetMultithreadProtected(TRUE);

    checkHr(device.As(&videoDevice), "ID3D11VideoDevice");
    checkHr(device.As(&device1), "ID3D11Device1");
    checkHr(context.As(&videoContext), "ID3D11VideoContext");
    checkHr(MFCreateDXGIDeviceManager(&resetToken, &dxgiManager), "MFCreateDXGIDeviceManager");
    checkHr(dxgiManager->ResetDevice(device.Get(), resetToken), "ResetDevice");

    // Compile HLSL shaders once.
    ComPtr<ID3DBlob> vsBlob, psBlob, psOvBlob, errBlob;
    HRESULT hrVs = D3DCompile(kShaderSource, strlen(kShaderSource), "compositor.hlsl", nullptr, nullptr, "VSMain", "vs_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &vsBlob, &errBlob);
    if (FAILED(hrVs)) throw std::runtime_error(std::string("VS compile: ") + (errBlob ? (const char*)errBlob->GetBufferPointer() : ""));
    HRESULT hrPs = D3DCompile(kShaderSource, strlen(kShaderSource), "compositor.hlsl", nullptr, nullptr, "PSMain", "ps_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &psBlob, &errBlob);
    if (FAILED(hrPs)) throw std::runtime_error(std::string("PS compile: ") + (errBlob ? (const char*)errBlob->GetBufferPointer() : ""));
    HRESULT hrOv = D3DCompile(kShaderSource, strlen(kShaderSource), "compositor.hlsl", nullptr, nullptr, "PSOverlay", "ps_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &psOvBlob, &errBlob);
    if (FAILED(hrOv)) throw std::runtime_error(std::string("PSOverlay compile: ") + (errBlob ? (const char*)errBlob->GetBufferPointer() : ""));

    checkHr(device->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &vs), "CreateVertexShader");
    checkHr(device->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, &ps), "CreatePixelShader");
    checkHr(device->CreatePixelShader(psOvBlob->GetBufferPointer(), psOvBlob->GetBufferSize(), nullptr, &psOverlay), "CreatePixelShader(overlay)");

    D3D11_BUFFER_DESC cbDesc = {};
    cbDesc.ByteWidth = sizeof(LayerCB);
    cbDesc.Usage = D3D11_USAGE_DYNAMIC;
    cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cbDesc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    checkHr(device->CreateBuffer(&cbDesc, nullptr, &cb), "Create constant buffer");

    D3D11_SAMPLER_DESC sDesc = {};
    sDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sDesc.AddressU = sDesc.AddressV = sDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    checkHr(device->CreateSamplerState(&sDesc, &sampler), "Create sampler");

    D3D11_BLEND_DESC bAlpha = {};
    bAlpha.RenderTarget[0].BlendEnable = TRUE;
    bAlpha.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
    bAlpha.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bAlpha.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
    bAlpha.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bAlpha.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    bAlpha.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
    bAlpha.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    checkHr(device->CreateBlendState(&bAlpha, &blendAlpha), "Create alpha blend");

    D3D11_BLEND_DESC bAdd = bAlpha;
    bAdd.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
    bAdd.RenderTarget[0].DestBlend = D3D11_BLEND_ONE;
    bAdd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bAdd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ONE;
    checkHr(device->CreateBlendState(&bAdd, &blendAdd), "Create additive blend");

    D3D11_BLEND_DESC bPremul = bAlpha;
    bPremul.RenderTarget[0].SrcBlend = D3D11_BLEND_ONE;
    bPremul.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bPremul.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bPremul.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    checkHr(device->CreateBlendState(&bPremul, &blendPremul), "Create premultiplied blend");

    D3D11_RASTERIZER_DESC rDesc = {};
    rDesc.FillMode = D3D11_FILL_SOLID;
    rDesc.CullMode = D3D11_CULL_NONE;
    checkHr(device->CreateRasterizerState(&rDesc, &rasterizer), "Create rasterizer");

    nvLibrary = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!nvLibrary) throw std::runtime_error("nvEncodeAPI64.dll unavailable");
    auto create = reinterpret_cast<NVENCSTATUS(NVENCAPI*)(NV_ENCODE_API_FUNCTION_LIST*)>(GetProcAddress(nvLibrary, "NvEncodeAPICreateInstance"));
    if (!create) throw std::runtime_error("NvEncodeAPICreateInstance unavailable");
    checkNv(create(&nvApi), "NvEncodeAPICreateInstance");
  }

  ~GpuCompositorDaemon() {
    if (nvLibrary) FreeLibrary(nvLibrary);
    MFShutdown();
    CoUninitialize();
  }

  void ensureOverlayTextures(unsigned w, unsigned h) {
    if (ovTexW == w && ovTexH == h && ovTexBgra && ovTexRgba) return;
    ovTexW = w; ovTexH = h;
    ovTexBgra.Reset(); ovTexRgba.Reset(); ovSrvBgra.Reset(); ovSrvRgba.Reset();
    D3D11_TEXTURE2D_DESC d = {};
    d.Width = w; d.Height = h; d.MipLevels = 1; d.ArraySize = 1;
    d.SampleDesc.Count = 1; d.Usage = D3D11_USAGE_DEFAULT; d.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    d.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    checkHr(device->CreateTexture2D(&d, nullptr, &ovTexBgra), "Create BGRA overlay tex");
    checkHr(device->CreateShaderResourceView(ovTexBgra.Get(), nullptr, &ovSrvBgra), "Create BGRA overlay SRV");
    d.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    checkHr(device->CreateTexture2D(&d, nullptr, &ovTexRgba), "Create RGBA overlay tex");
    checkHr(device->CreateShaderResourceView(ovTexRgba.Get(), nullptr, &ovSrvRgba), "Create RGBA overlay SRV");
  }

  void ensureTargets(unsigned w, unsigned h, unsigned fpsNum, unsigned fpsDen) {
    if (cachedW == w && cachedH == h && rtTex && vp) return;
    cachedW = w; cachedH = h;
    rtTex.Reset(); rtv.Reset(); vpEnum.Reset(); vp.Reset(); vpInput.Reset();
    for (unsigned i = 0; i < kRingSize; ++i) { nv12Ring[i].Reset(); vpOut[i].Reset(); }

    D3D11_TEXTURE2D_DESC rtDesc = {};
    rtDesc.Width = w; rtDesc.Height = h; rtDesc.MipLevels = 1; rtDesc.ArraySize = 1;
    rtDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    rtDesc.SampleDesc.Count = 1;
    rtDesc.Usage = D3D11_USAGE_DEFAULT;
    rtDesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    checkHr(device->CreateTexture2D(&rtDesc, nullptr, &rtTex), "Create RT texture");
    checkHr(device->CreateRenderTargetView(rtTex.Get(), nullptr, &rtv), "Create RTV");

    D3D11_VIDEO_PROCESSOR_CONTENT_DESC content = {};
    content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    content.InputWidth = content.OutputWidth = w;
    content.InputHeight = content.OutputHeight = h;
    content.InputFrameRate = content.OutputFrameRate = { fpsNum, fpsDen };
    content.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    checkHr(videoDevice->CreateVideoProcessorEnumerator(&content, &vpEnum), "Create VP enumerator");
    checkHr(videoDevice->CreateVideoProcessor(vpEnum.Get(), 0, &vp), "Create VP");

    D3D11_VIDEO_PROCESSOR_COLOR_SPACE rgb = {}; rgb.RGB_Range = 0; rgb.YCbCr_Matrix = 1; rgb.Nominal_Range = 2;
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE yuv = {}; yuv.YCbCr_Matrix = 1; yuv.Nominal_Range = 1;
    videoContext->VideoProcessorSetStreamColorSpace(vp.Get(), 0, &rgb);
    videoContext->VideoProcessorSetOutputColorSpace(vp.Get(), &yuv);
    videoContext->VideoProcessorSetStreamFrameFormat(vp.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    videoContext->VideoProcessorSetStreamAutoProcessingMode(vp.Get(), 0, FALSE);
    RECT rect = { 0, 0, static_cast<LONG>(w), static_cast<LONG>(h) };
    videoContext->VideoProcessorSetStreamSourceRect(vp.Get(), 0, TRUE, &rect);
    videoContext->VideoProcessorSetStreamDestRect(vp.Get(), 0, TRUE, &rect);
    videoContext->VideoProcessorSetOutputTargetRect(vp.Get(), TRUE, &rect);

    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inDesc = {};
    inDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    checkHr(videoDevice->CreateVideoProcessorInputView(rtTex.Get(), vpEnum.Get(), &inDesc, &vpInput), "Create VP input view");

    D3D11_TEXTURE2D_DESC nvDesc = {};
    nvDesc.Width = w; nvDesc.Height = h; nvDesc.MipLevels = 1; nvDesc.ArraySize = 1;
    nvDesc.Format = DXGI_FORMAT_NV12;
    nvDesc.SampleDesc.Count = 1;
    nvDesc.Usage = D3D11_USAGE_DEFAULT;
    nvDesc.BindFlags = D3D11_BIND_RENDER_TARGET;
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outDesc = {};
    outDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    for (unsigned i = 0; i < kRingSize; ++i) {
      checkHr(device->CreateTexture2D(&nvDesc, nullptr, &nv12Ring[i]), "Create NV12 ring texture");
      checkHr(videoDevice->CreateVideoProcessorOutputView(nv12Ring[i].Get(), vpEnum.Get(), &outDesc, &vpOut[i]), "Create VP output view");
    }
  }

  void renderPlan(const RenderPlan& plan) {
    const auto t0 = Clock::now();
    if (!plan.outW || !plan.outH || plan.outW % 2 || plan.outH % 2 || plan.outW > 4096 || plan.outH > 4096) {
      throw std::runtime_error("Unsupported output dimensions");
    }
    ensureTargets(plan.outW, plan.outH, plan.fpsNum, plan.fpsDen);

    std::ofstream output(utf8ToWide(plan.output), std::ios::binary);
    if (!output) throw std::runtime_error("Cannot open output H.264 file: " + plan.output);

    // Open NVENC session with 4-slot async ring buffer.
    void* session = nullptr;
    NV_ENC_REGISTERED_PTR registered[kRingSize] = {};
    NV_ENC_OUTPUT_PTR bitstreams[kRingSize] = {};
    NV_ENC_INPUT_PTR mapped[kRingSize] = {};
    bool inFlight[kRingSize] = {};

    auto cleanupEnc = [&]() {
      if (!session) return;
      for (unsigned i = 0; i < kRingSize; ++i) {
        if (mapped[i]) { nvApi.nvEncUnmapInputResource(session, mapped[i]); mapped[i] = nullptr; }
        if (bitstreams[i]) { nvApi.nvEncDestroyBitstreamBuffer(session, bitstreams[i]); bitstreams[i] = nullptr; }
        if (registered[i]) { nvApi.nvEncUnregisterResource(session, registered[i]); registered[i] = nullptr; }
      }
      nvApi.nvEncDestroyEncoder(session);
      session = nullptr;
    };

    try {
      NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = { NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER };
      open.device = device.Get();
      open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
      open.apiVersion = NVENCAPI_VERSION;
      checkNv(nvApi.nvEncOpenEncodeSessionEx(&open, &session), "Open NVENC session");

      GUID presetGuid = (plan.preset == "p1") ? NV_ENC_PRESET_P1_GUID : NV_ENC_PRESET_P4_GUID;
      NV_ENC_PRESET_CONFIG presetCfg = { NV_ENC_PRESET_CONFIG_VER };
      presetCfg.presetCfg.version = NV_ENC_CONFIG_VER;
      checkNv(nvApi.nvEncGetEncodePresetConfigEx(session, NV_ENC_CODEC_H264_GUID, presetGuid, NV_ENC_TUNING_INFO_HIGH_QUALITY, &presetCfg), "Get preset config");

      auto& cfg = presetCfg.presetCfg;
      cfg.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
      cfg.gopLength = 60;
      cfg.frameIntervalP = 1;
      cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
      cfg.rcParams.constQP.qpInterP = cfg.rcParams.constQP.qpInterB = cfg.rcParams.constQP.qpIntra = plan.qp;
      cfg.rcParams.enableLookahead = 0;
      cfg.encodeCodecConfig.h264Config.idrPeriod = 60;
      cfg.encodeCodecConfig.h264Config.repeatSPSPPS = 1;
      auto& vui = cfg.encodeCodecConfig.h264Config.h264VUIParameters;
      vui.videoSignalTypePresentFlag = 1;
      vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
      vui.videoFullRangeFlag = 0;
      vui.colourDescriptionPresentFlag = 1;
      vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
      vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
      vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;

      NV_ENC_INITIALIZE_PARAMS init = { NV_ENC_INITIALIZE_PARAMS_VER };
      init.encodeGUID = NV_ENC_CODEC_H264_GUID;
      init.presetGUID = presetGuid;
      init.encodeWidth = init.darWidth = plan.outW;
      init.encodeHeight = init.darHeight = plan.outH;
      init.frameRateNum = plan.fpsNum;
      init.frameRateDen = plan.fpsDen;
      init.enablePTD = 1;
      init.tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY;
      init.encodeConfig = &cfg;
      checkNv(nvApi.nvEncInitializeEncoder(session, &init), "Initialize NVENC");

      for (unsigned i = 0; i < kRingSize; ++i) {
        NV_ENC_REGISTER_RESOURCE reg = { NV_ENC_REGISTER_RESOURCE_VER };
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = nv12Ring[i].Get();
        reg.width = plan.outW;
        reg.height = plan.outH;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        reg.bufferUsage = NV_ENC_INPUT_IMAGE;
        checkNv(nvApi.nvEncRegisterResource(session, &reg), "Register NV12 ring resource");
        registered[i] = reg.registeredResource;

        NV_ENC_CREATE_BITSTREAM_BUFFER bs = { NV_ENC_CREATE_BITSTREAM_BUFFER_VER };
        checkNv(nvApi.nvEncCreateBitstreamBuffer(session, &bs), "Create bitstream buffer");
        bitstreams[i] = bs.bitstreamBuffer;
      }

      auto drainSlot = [&](unsigned slot) {
        if (!inFlight[slot]) return;
        NV_ENC_LOCK_BITSTREAM lock = { NV_ENC_LOCK_BITSTREAM_VER };
        lock.outputBitstream = bitstreams[slot];
        checkNv(nvApi.nvEncLockBitstream(session, &lock), "Lock bitstream");
        output.write(static_cast<const char*>(lock.bitstreamBufferPtr), lock.bitstreamSizeInBytes);
        checkNv(nvApi.nvEncUnlockBitstream(session, bitstreams[slot]), "Unlock bitstream");
        checkNv(nvApi.nvEncUnmapInputResource(session, mapped[slot]), "Unmap input resource");
        mapped[slot] = nullptr;
        inFlight[slot] = false;
        if (!output) throw std::runtime_error("Write H.264 failed");
      };

      // Lazily open source decoders only when first referenced.
      std::unordered_map<int, std::unique_ptr<VideoSource>> decoders;
      auto getDecoder = [&](int sourceId) -> VideoSource* {
        auto it = decoders.find(sourceId);
        if (it != decoders.end()) return it->second.get();
        auto sit = plan.sources.find(sourceId);
        if (sit == plan.sources.end()) throw std::runtime_error("Unknown sourceId");
        auto dec = std::make_unique<VideoSource>();
        dec->open(sit->second, device.Get(), dxgiManager.Get(), context.Get());
        auto* ptr = dec.get();
        decoders[sourceId] = std::move(dec);
        return ptr;
      };

      // Configure static pipeline state once per job.
      D3D11_VIEWPORT vpRect = { 0.0f, 0.0f, static_cast<float>(plan.outW), static_cast<float>(plan.outH), 0.0f, 1.0f };
      context->RSSetViewports(1, &vpRect);
      context->RSSetState(rasterizer.Get());
      context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
      context->IASetInputLayout(nullptr);
      context->VSSetShader(vs.Get(), nullptr, 0);
      context->PSSetShader(ps.Get(), nullptr, 0);
      ID3D11SamplerState* samps[1] = { sampler.Get() };
      context->PSSetSamplers(0, 1, samps);
      ID3D11Buffer* cbs[1] = { cb.Get() };
      context->PSSetConstantBuffers(0, 1, cbs);

      const float clearColor[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
      const float blendFactor[4] = { 0, 0, 0, 0 };
      const double degToRad = 3.14159265358979323846 / 180.0;

      // Optional packed overlay file for transparent HTML graphics.
      std::ifstream ovStream;
      if (!plan.overlayPack.empty()) {
        ovStream.open(utf8ToWide(plan.overlayPack), std::ios::binary);
        if (!ovStream) throw std::runtime_error("Cannot open overlay pack: " + plan.overlayPack);
      }
      std::vector<char> ovScratch;
      int lastOvId = -1;

      const unsigned totalFrames = static_cast<unsigned>(plan.frames.size());
      for (unsigned f = 0; f < totalFrames; ++f) {
        const unsigned slot = f % kRingSize;
        if (inFlight[slot]) drainSlot(slot);

        ID3D11RenderTargetView* rtvs[1] = { rtv.Get() };
        context->OMSetRenderTargets(1, rtvs, nullptr);
        context->ClearRenderTargetView(rtv.Get(), clearColor);

        for (const auto& layer : plan.frames[f].layers) {
          if (layer.isOverlay) {
            auto oit = plan.overlays.find(layer.sourceId);
            if (oit == plan.overlays.end()) throw std::runtime_error("Unknown overlay ID");
            const auto& ov = oit->second;
            ensureOverlayTextures(ov.width, ov.height);
            if (lastOvId != ov.id) {
              const size_t byteLen = static_cast<size_t>(ov.width) * ov.height * 4;
              if (ovScratch.size() < byteLen) ovScratch.resize(byteLen);
              ovStream.seekg(static_cast<std::streamoff>(ov.offset), std::ios::beg);
              ovStream.read(ovScratch.data(), static_cast<std::streamsize>(byteLen));
              if (!ovStream) throw std::runtime_error("Failed reading overlay bytes");
              context->UpdateSubresource(ov.isBgra ? ovTexBgra.Get() : ovTexRgba.Get(), 0, nullptr, ovScratch.data(), ov.width * 4, 0);
              lastOvId = ov.id;
            }
            D3D11_MAPPED_SUBRESOURCE mappedCb;
            checkHr(context->Map(cb.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mappedCb), "Map CB (overlay)");
            auto* c = static_cast<LayerCB*>(mappedCb.pData);
            c->fitFill = ov.premultiplied ? 1.0f : 0.0f;
            c->scaleVal = 1.0f;
            c->opacity = layer.opacity;
            context->Unmap(cb.Get(), 0);

            context->PSSetShader(psOverlay.Get(), nullptr, 0);
            context->OMSetBlendState(ov.premultiplied ? blendPremul.Get() : blendAlpha.Get(), blendFactor, 0xffffffff);
            ID3D11ShaderResourceView* ovSrv[1] = { ov.isBgra ? ovSrvBgra.Get() : ovSrvRgba.Get() };
            context->PSSetShaderResources(2, 1, ovSrv);
            context->Draw(3, 0);
            continue;
          }

          VideoSource* dec = getDecoder(layer.sourceId);
          dec->decodeTo(layer.targetPts, device.Get(), context.Get());

          D3D11_MAPPED_SUBRESOURCE mappedCb;
          checkHr(context->Map(cb.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mappedCb), "Map CB");
          auto* c = static_cast<LayerCB*>(mappedCb.pData);
          double rad = static_cast<double>(layer.rotDeg) * degToRad;
          c->logicalW = static_cast<float>(plan.logicalW);
          c->logicalH = static_cast<float>(plan.logicalH);
          c->srcW = static_cast<float>(dec->srcW);
          c->srcH = static_cast<float>(dec->srcH);
          c->texW = static_cast<float>(dec->texW);
          c->texH = static_cast<float>(dec->texH);
          c->tx = layer.x;
          c->ty = layer.y;
          c->scaleVal = layer.scale;
          c->cosRot = static_cast<float>(std::cos(rad));
          c->sinRot = static_cast<float>(std::sin(rad));
          c->fitFill = layer.fitFill ? 1.0f : 0.0f;
          c->zoomVal = layer.zoom;
          c->cropX = layer.cropX;
          c->cropY = layer.cropY;
          c->opacity = layer.opacity;
          context->Unmap(cb.Get(), 0);

          context->PSSetShader(ps.Get(), nullptr, 0);
          context->OMSetBlendState(layer.additive ? blendAdd.Get() : blendAlpha.Get(), blendFactor, 0xffffffff);
          ID3D11ShaderResourceView* srvs[2] = { dec->srvY.Get(), dec->srvUV.Get() };
          context->PSSetShaderResources(0, 2, srvs);
          context->Draw(3, 0);
        }

        // Unbind SRVs and RTV before VideoProcessorBlt.
        ID3D11ShaderResourceView* nullSrvs[3] = { nullptr, nullptr, nullptr };
        context->PSSetShaderResources(0, 3, nullSrvs);
        ID3D11RenderTargetView* nullRtv[1] = { nullptr };
        context->OMSetRenderTargets(1, nullRtv, nullptr);

        D3D11_VIDEO_PROCESSOR_STREAM stream = {};
        stream.Enable = TRUE;
        stream.pInputSurface = vpInput.Get();
        checkHr(videoContext->VideoProcessorBlt(vp.Get(), vpOut[slot].Get(), f, 1, &stream), "VideoProcessorBlt");

        NV_ENC_MAP_INPUT_RESOURCE map = { NV_ENC_MAP_INPUT_RESOURCE_VER };
        map.registeredResource = registered[slot];
        checkNv(nvApi.nvEncMapInputResource(session, &map), "Map NVENC input");
        mapped[slot] = map.mappedResource;

        NV_ENC_PIC_PARAMS pic = { NV_ENC_PIC_PARAMS_VER };
        pic.inputWidth = plan.outW;
        pic.inputHeight = plan.outH;
        pic.inputBuffer = mapped[slot];
        pic.bufferFmt = map.mappedBufferFmt;
        pic.outputBitstream = bitstreams[slot];
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        pic.inputTimeStamp = f;
        pic.inputDuration = 1;
        checkNv(nvApi.nvEncEncodePicture(session, &pic), "nvEncEncodePicture");
        inFlight[slot] = true;
      }

      // Drain remaining in-flight frames in exact FIFO order.
      unsigned startDrain = totalFrames >= kRingSize ? (totalFrames - kRingSize) : 0;
      for (unsigned f = startDrain; f < totalFrames; ++f) {
        drainSlot(f % kRingSize);
      }

      NV_ENC_PIC_PARAMS eos = { NV_ENC_PIC_PARAMS_VER };
      eos.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
      checkNv(nvApi.nvEncEncodePicture(session, &eos), "NVENC EOS");

      output.close();
      cleanupEnc();

      std::cout << "{\"ok\":true,\"frames\":" << totalFrames << ",\"ms\":" << msSince(t0) << "}" << std::endl;
    } catch (...) {
      cleanupEnc();
      throw;
    }
  }

  // ---- Zero-copy streaming shared-texture overlay session ----
  struct StreamState {
    HANDLE parent = nullptr;
    RenderPlan plan;
    std::ofstream output;
    void* session = nullptr;
    NV_ENC_REGISTERED_PTR registered[kRingSize] = {};
    NV_ENC_OUTPUT_PTR bitstreams[kRingSize] = {};
    NV_ENC_INPUT_PTR mapped[kRingSize] = {};
    bool inFlight[kRingSize] = {};
    std::unordered_map<int, std::unique_ptr<VideoSource>> decoders;
    unsigned frame = 0;
    Clock::time_point started;
  };
  std::unique_ptr<StreamState> stream;

  void closeStream() {
    if (!stream) return;
    if (stream->session) {
      for (unsigned i = 0; i < kRingSize; ++i) {
        if (stream->mapped[i]) nvApi.nvEncUnmapInputResource(stream->session, stream->mapped[i]);
        if (stream->bitstreams[i]) nvApi.nvEncDestroyBitstreamBuffer(stream->session, stream->bitstreams[i]);
        if (stream->registered[i]) nvApi.nvEncUnregisterResource(stream->session, stream->registered[i]);
      }
      nvApi.nvEncDestroyEncoder(stream->session);
      stream->session = nullptr;
    }
    if (stream->parent) { CloseHandle(stream->parent); stream->parent = nullptr; }
    stream.reset();
  }

  unsigned readTokenPixel(ID3D11Texture2D* tex, unsigned w, unsigned h, unsigned pad, DXGI_FORMAT fmt) {
    D3D11_TEXTURE2D_DESC d = {};
    if (tokenPixel) tokenPixel->GetDesc(&d);
    if (!tokenPixel || d.Format != fmt) {
      tokenPixel.Reset();
      d = {}; d.Width = d.Height = d.MipLevels = d.ArraySize = d.SampleDesc.Count = 1;
      d.Format = fmt; d.Usage = D3D11_USAGE_STAGING; d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      checkHr(device->CreateTexture2D(&d, nullptr, &tokenPixel), "Create token pixel");
    }
    D3D11_BOX box = { w - 4, h + pad - 4, 0, w - 3, h + pad - 3, 1 };
    context->CopySubresourceRegion(tokenPixel.Get(), 0, 0, 0, 0, tex, 0, &box);
    D3D11_MAPPED_SUBRESOURCE m;
    checkHr(context->Map(tokenPixel.Get(), 0, D3D11_MAP_READ, 0, &m), "Map token pixel");
    auto p = static_cast<unsigned char*>(m.pData);
    unsigned val = (fmt == DXGI_FORMAT_B8G8R8A8_UNORM) ? (p[2] | (p[1] << 8) | (p[0] << 16)) : (p[0] | (p[1] << 8) | (p[2] << 16));
    context->Unmap(tokenPixel.Get(), 0);
    return val;
  }

  void drainStreamSlot(unsigned slot) {
    if (!stream || !stream->inFlight[slot]) return;
    NV_ENC_LOCK_BITSTREAM lock = { NV_ENC_LOCK_BITSTREAM_VER };
    lock.outputBitstream = stream->bitstreams[slot];
    checkNv(nvApi.nvEncLockBitstream(stream->session, &lock), "Stream lock bitstream");
    stream->output.write(static_cast<const char*>(lock.bitstreamBufferPtr), lock.bitstreamSizeInBytes);
    checkNv(nvApi.nvEncUnlockBitstream(stream->session, stream->bitstreams[slot]), "Stream unlock bitstream");
    checkNv(nvApi.nvEncUnmapInputResource(stream->session, stream->mapped[slot]), "Stream unmap input");
    stream->mapped[slot] = nullptr;
    stream->inFlight[slot] = false;
    if (!stream->output) throw std::runtime_error("Write H.264 failed");
  }

  void renderStreamFrame(ID3D11ShaderResourceView* sharedOvSrv, float ovUvScaleY) {
    auto& st = *stream;
    const unsigned f = st.frame;
    if (f >= st.plan.frames.size()) throw std::runtime_error("Stream frame out of range");
    const unsigned slot = f % kRingSize;
    if (st.inFlight[slot]) drainStreamSlot(slot);

    D3D11_VIEWPORT vpRect = { 0.0f, 0.0f, static_cast<float>(st.plan.outW), static_cast<float>(st.plan.outH), 0.0f, 1.0f };
    context->RSSetViewports(1, &vpRect);
    context->RSSetState(rasterizer.Get());
    context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context->IASetInputLayout(nullptr);
    context->VSSetShader(vs.Get(), nullptr, 0);
    ID3D11SamplerState* samps[1] = { sampler.Get() };
    context->PSSetSamplers(0, 1, samps);
    ID3D11Buffer* cbs[1] = { cb.Get() };
    context->PSSetConstantBuffers(0, 1, cbs);

    const float clearColor[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
    const float blendFactor[4] = { 0, 0, 0, 0 };
    const double degToRad = 3.14159265358979323846 / 180.0;

    ID3D11RenderTargetView* rtvs[1] = { rtv.Get() };
    context->OMSetRenderTargets(1, rtvs, nullptr);
    context->ClearRenderTargetView(rtv.Get(), clearColor);

    for (const auto& layer : st.plan.frames[f].layers) {
      if (layer.isOverlay) continue;
      auto it = st.decoders.find(layer.sourceId);
      VideoSource* dec = nullptr;
      if (it != st.decoders.end()) {
        dec = it->second.get();
      } else {
        auto sit = st.plan.sources.find(layer.sourceId);
        if (sit == st.plan.sources.end()) throw std::runtime_error("Unknown sourceId");
        auto d = std::make_unique<VideoSource>();
        d->open(sit->second, device.Get(), dxgiManager.Get(), context.Get());
        dec = d.get();
        st.decoders[layer.sourceId] = std::move(d);
      }
      dec->decodeTo(layer.targetPts, device.Get(), context.Get());

      D3D11_MAPPED_SUBRESOURCE mappedCb;
      checkHr(context->Map(cb.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mappedCb), "Map CB");
      auto* c = static_cast<LayerCB*>(mappedCb.pData);
      double rad = static_cast<double>(layer.rotDeg) * degToRad;
      c->logicalW = static_cast<float>(st.plan.logicalW);
      c->logicalH = static_cast<float>(st.plan.logicalH);
      c->srcW = static_cast<float>(dec->srcW);
      c->srcH = static_cast<float>(dec->srcH);
      c->texW = static_cast<float>(dec->texW);
      c->texH = static_cast<float>(dec->texH);
      c->tx = layer.x; c->ty = layer.y;
      c->scaleVal = layer.scale;
      c->cosRot = static_cast<float>(std::cos(rad));
      c->sinRot = static_cast<float>(std::sin(rad));
      c->fitFill = layer.fitFill ? 1.0f : 0.0f;
      c->zoomVal = layer.zoom; c->cropX = layer.cropX; c->cropY = layer.cropY; c->opacity = layer.opacity;
      context->Unmap(cb.Get(), 0);

      context->PSSetShader(ps.Get(), nullptr, 0);
      context->OMSetBlendState(layer.additive ? blendAdd.Get() : blendAlpha.Get(), blendFactor, 0xffffffff);
      ID3D11ShaderResourceView* srvs[2] = { dec->srvY.Get(), dec->srvUV.Get() };
      context->PSSetShaderResources(0, 2, srvs);
      context->Draw(3, 0);
    }

    if (sharedOvSrv) {
      D3D11_MAPPED_SUBRESOURCE mappedCb;
      checkHr(context->Map(cb.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mappedCb), "Map CB (shared overlay)");
      auto* c = static_cast<LayerCB*>(mappedCb.pData);
      c->fitFill = 1.0f; // Electron shared textures are premultiplied BGRA
      c->scaleVal = ovUvScaleY;
      c->opacity = 1.0f;
      context->Unmap(cb.Get(), 0);

      context->PSSetShader(psOverlay.Get(), nullptr, 0);
      context->OMSetBlendState(blendPremul.Get(), blendFactor, 0xffffffff);
      ID3D11ShaderResourceView* ovSrv[1] = { sharedOvSrv };
      context->PSSetShaderResources(2, 1, ovSrv);
      context->Draw(3, 0);
    }

    ID3D11ShaderResourceView* nullSrvs[3] = { nullptr, nullptr, nullptr };
    context->PSSetShaderResources(0, 3, nullSrvs);
    ID3D11RenderTargetView* nullRtv[1] = { nullptr };
    context->OMSetRenderTargets(1, nullRtv, nullptr);

    D3D11_VIDEO_PROCESSOR_STREAM vpStream = {};
    vpStream.Enable = TRUE;
    vpStream.pInputSurface = vpInput.Get();
    checkHr(videoContext->VideoProcessorBlt(vp.Get(), vpOut[slot].Get(), f, 1, &vpStream), "Stream VP blt");

    NV_ENC_MAP_INPUT_RESOURCE map = { NV_ENC_MAP_INPUT_RESOURCE_VER };
    map.registeredResource = st.registered[slot];
    checkNv(nvApi.nvEncMapInputResource(st.session, &map), "Stream map NVENC");
    st.mapped[slot] = map.mappedResource;

    NV_ENC_PIC_PARAMS pic = { NV_ENC_PIC_PARAMS_VER };
    pic.inputWidth = st.plan.outW; pic.inputHeight = st.plan.outH;
    pic.inputBuffer = st.mapped[slot]; pic.bufferFmt = map.mappedBufferFmt;
    pic.outputBitstream = st.bitstreams[slot];
    pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
    pic.inputTimeStamp = f; pic.inputDuration = 1;
    checkNv(nvApi.nvEncEncodePicture(st.session, &pic), "Stream nvEncEncodePicture");
    st.inFlight[slot] = true;
    st.frame++;
  }

  void streamBegin(DWORD parentPid, const std::string& planPath) {
    closeStream();
    auto st = std::make_unique<StreamState>();
    st->started = Clock::now();
    st->plan = loadPlan(planPath);
    if (!st->plan.outW || !st->plan.outH || st->plan.outW % 2 || st->plan.outH % 2 || st->plan.outW > 4096 || st->plan.outH > 4096) {
      throw std::runtime_error("Unsupported output dimensions");
    }
    st->parent = OpenProcess(PROCESS_DUP_HANDLE, FALSE, parentPid);
    if (!st->parent) throw std::runtime_error("Cannot open parent Electron process");
    ensureTargets(st->plan.outW, st->plan.outH, st->plan.fpsNum, st->plan.fpsDen);
    st->output.open(utf8ToWide(st->plan.output), std::ios::binary);
    if (!st->output) throw std::runtime_error("Cannot open stream H.264 output");

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = { NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER };
    open.device = device.Get(); open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX; open.apiVersion = NVENCAPI_VERSION;
    checkNv(nvApi.nvEncOpenEncodeSessionEx(&open, &st->session), "Stream open NVENC");
    GUID presetGuid = (st->plan.preset == "p1") ? NV_ENC_PRESET_P1_GUID : NV_ENC_PRESET_P4_GUID;
    NV_ENC_PRESET_CONFIG presetCfg = { NV_ENC_PRESET_CONFIG_VER }; presetCfg.presetCfg.version = NV_ENC_CONFIG_VER;
    checkNv(nvApi.nvEncGetEncodePresetConfigEx(st->session, NV_ENC_CODEC_H264_GUID, presetGuid, NV_ENC_TUNING_INFO_HIGH_QUALITY, &presetCfg), "Stream preset");
    auto& cfg = presetCfg.presetCfg;
    cfg.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID; cfg.gopLength = 60; cfg.frameIntervalP = 1;
    cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
    cfg.rcParams.constQP.qpInterP = cfg.rcParams.constQP.qpInterB = cfg.rcParams.constQP.qpIntra = st->plan.qp;
    cfg.rcParams.enableLookahead = 0;
    cfg.encodeCodecConfig.h264Config.idrPeriod = 60;
    cfg.encodeCodecConfig.h264Config.repeatSPSPPS = 1;
    auto& vui = cfg.encodeCodecConfig.h264Config.h264VUIParameters;
    vui.videoSignalTypePresentFlag = 1; vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED; vui.videoFullRangeFlag = 0;
    vui.colourDescriptionPresentFlag = 1; vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
    vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709; vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;

    NV_ENC_INITIALIZE_PARAMS init = { NV_ENC_INITIALIZE_PARAMS_VER };
    init.encodeGUID = NV_ENC_CODEC_H264_GUID; init.presetGUID = presetGuid;
    init.encodeWidth = init.darWidth = st->plan.outW; init.encodeHeight = init.darHeight = st->plan.outH;
    init.frameRateNum = st->plan.fpsNum; init.frameRateDen = st->plan.fpsDen;
    init.enablePTD = 1; init.tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY; init.encodeConfig = &cfg;
    checkNv(nvApi.nvEncInitializeEncoder(st->session, &init), "Stream init NVENC");

    for (unsigned i = 0; i < kRingSize; ++i) {
      NV_ENC_REGISTER_RESOURCE reg = { NV_ENC_REGISTER_RESOURCE_VER };
      reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX; reg.resourceToRegister = nv12Ring[i].Get();
      reg.width = st->plan.outW; reg.height = st->plan.outH; reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12; reg.bufferUsage = NV_ENC_INPUT_IMAGE;
      checkNv(nvApi.nvEncRegisterResource(st->session, &reg), "Stream register NV12");
      st->registered[i] = reg.registeredResource;
      NV_ENC_CREATE_BITSTREAM_BUFFER bs = { NV_ENC_CREATE_BITSTREAM_BUFFER_VER };
      checkNv(nvApi.nvEncCreateBitstreamBuffer(st->session, &bs), "Stream create bitstream");
      st->bitstreams[i] = bs.bitstreamBuffer;
    }
    stream = std::move(st);
    std::cout << "{\"ok\":true}" << std::endl;
  }

  void streamVideo(unsigned count) {
    if (!stream) throw std::runtime_error("No active stream");
    for (unsigned i = 0; i < count; ++i) renderStreamFrame(nullptr, 1.0f);
    std::cout << "{\"ok\":true,\"frames\":" << count << "}" << std::endl;
  }

  void streamOverlay(uintptr_t rawHandle, unsigned wantedToken) {
    if (!stream) throw std::runtime_error("No active stream");
    HANDLE dup = nullptr;
    if (!DuplicateHandle(stream->parent, reinterpret_cast<HANDLE>(rawHandle), GetCurrentProcess(), &dup, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
      throw std::runtime_error("DuplicateHandle failed for shared overlay");
    }
    ComPtr<ID3D11Texture2D> sharedTex;
    HRESULT hr = device1->OpenSharedResource1(dup, IID_PPV_ARGS(&sharedTex));
    CloseHandle(dup);
    checkHr(hr, "OpenSharedResource1(overlay)");
    D3D11_TEXTURE2D_DESC desc; sharedTex->GetDesc(&desc);
    const unsigned pad = 8;
    if (desc.Width != stream->plan.outW || desc.Height != stream->plan.outH + pad) {
      throw std::runtime_error("Shared overlay geometry mismatch");
    }
    unsigned seen = readTokenPixel(sharedTex.Get(), stream->plan.outW, stream->plan.outH, pad, desc.Format);
    if (seen != wantedToken) {
      std::cout << "{\"ok\":true,\"accepted\":false,\"seen\":" << seen << "}" << std::endl;
      return;
    }
    ComPtr<ID3D11ShaderResourceView> srv;
    checkHr(device->CreateShaderResourceView(sharedTex.Get(), nullptr, &srv), "Create shared overlay SRV");
    float uvScaleY = static_cast<float>(stream->plan.outH) / static_cast<float>(stream->plan.outH + pad);
    renderStreamFrame(srv.Get(), uvScaleY);
    std::cout << "{\"ok\":true,\"accepted\":true,\"frame\":" << (stream->frame - 1) << "}" << std::endl;
  }

  void streamEnd() {
    if (!stream) throw std::runtime_error("No active stream");
    const unsigned total = stream->frame;
    unsigned startDrain = total >= kRingSize ? (total - kRingSize) : 0;
    for (unsigned f = startDrain; f < total; ++f) drainStreamSlot(f % kRingSize);
    NV_ENC_PIC_PARAMS eos = { NV_ENC_PIC_PARAMS_VER };
    eos.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
    checkNv(nvApi.nvEncEncodePicture(stream->session, &eos), "Stream EOS");
    stream->output.close();
    double elapsed = msSince(stream->started);
    closeStream();
    std::cout << "{\"ok\":true,\"frames\":" << total << ",\"ms\":" << elapsed << "}" << std::endl;
  }
};

int main() {
  try {
    const auto bootStart = Clock::now();
    GpuCompositorDaemon daemon;
    std::cout << "{\"ready\":true,\"bootMs\":" << msSince(bootStart) << "}" << std::endl;

    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.empty()) continue;
      try {
        std::istringstream ss(line);
        std::string op;
        ss >> op;
        if (op == "ping") {
          std::cout << "{\"ok\":true}" << std::endl;
        } else if (op == "quit") {
          daemon.closeStream();
          std::cout << "{\"ok\":true}" << std::endl;
          break;
        } else if (op == "render") {
          std::string planPath;
          ss >> std::quoted(planPath);
          if (!ss) throw std::runtime_error("Missing plan path");
          RenderPlan plan = loadPlan(planPath);
          daemon.renderPlan(plan);
        } else if (op == "stream_begin") {
          DWORD pid = 0; std::string planPath;
          ss >> pid >> std::quoted(planPath);
          if (!ss) throw std::runtime_error("Invalid stream_begin");
          daemon.streamBegin(pid, planPath);
        } else if (op == "stream_video") {
          unsigned count = 0;
          ss >> count;
          if (!ss) throw std::runtime_error("Invalid stream_video");
          daemon.streamVideo(count);
        } else if (op == "stream_overlay") {
          uintptr_t handle = 0; unsigned tok = 0;
          ss >> std::hex >> handle >> std::dec >> tok;
          if (!ss) throw std::runtime_error("Invalid stream_overlay");
          daemon.streamOverlay(handle, tok);
        } else if (op == "stream_end") {
          daemon.streamEnd();
        } else {
          throw std::runtime_error("Unknown command: " + op);
        }
      } catch (const std::exception& e) {
        daemon.closeStream();
        std::cout << "{\"ok\":false,\"error\":\"" << jsonEscape(e.what()) << "\"}" << std::endl;
      }
    }
    return 0;
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  }
}
