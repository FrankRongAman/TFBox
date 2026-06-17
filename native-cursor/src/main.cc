// TeeWee Factory - Native Cursor Engine
// DirectX 11 Overlay + RawInput + Sprite Animation
// Build: node-gyp rebuild

#define UNICODE
#define _UNICODE
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <d3dcompiler.h>
#include <wincodec.h>
#include <shlwapi.h>
#include <atomic>
#include <thread>
#include <vector>
#include <string>
#include <queue>
#include <mutex>
#include <algorithm>
#include <fstream>

// Debug logging
static void DebugLog(const char* msg) {
    static std::ofstream log;
    if (!log.is_open()) {
        char path[MAX_PATH];
        GetTempPathA(MAX_PATH, path);
        strcat_s(path, "teewee-cursor.log");
        log.open(path, std::ios::app);
    }
    if (log.is_open()) log << msg << std::endl;
}
#define LOG(msg) DebugLog(msg)
#include <napi.h>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "d3dcompiler.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "Shlwapi.lib")

// ============================================================
//  Constants
// ============================================================
constexpr UINT OCR_NORMAL = 32512;

// ============================================================
//  Win32 cursor helpers (fallback for ShowCursor/FixCursor)
// ============================================================
using SetSystemCursorFunc = BOOL(WINAPI*)(HCURSOR, UINT);
using SystemParametersInfoFunc = BOOL(WINAPI*)(UINT, UINT, PVOID, UINT);

static SetSystemCursorFunc fnSetSystemCursor = nullptr;
static SystemParametersInfoFunc fnSystemParametersInfo = nullptr;

// ============================================================
//  Sprite Frame
// ============================================================
struct SpriteFrame {
    ID3D11ShaderResourceView* srv = nullptr;
    int width = 0, height = 0;
    ~SpriteFrame() { if (srv) srv->Release(); }
};

// ============================================================
//  Command queue (thread-safe)
// ============================================================
struct CursorCommand {
    enum Type { LoadFrames, SetState, SetHotspot, SetScale, Stop, ShowCursor };
    Type type;
    std::vector<std::string> frameDataUrls;     // LoadFrames
    std::string stateName;                      // SetState
    int hotX = 0, hotY = 0;                     // SetHotspot
    float scaleVal = 1.0f;                      // SetScale
};

class CommandQueue {
    std::queue<CursorCommand> q;
    std::mutex mtx;
public:
    void Push(const CursorCommand& cmd) { std::lock_guard<std::mutex> lock(mtx); q.push(cmd); }
    bool Pop(CursorCommand& cmd) { std::lock_guard<std::mutex> lock(mtx); if (q.empty()) return false; cmd = q.front(); q.pop(); return true; }
    void Clear() { std::lock_guard<std::mutex> lock(mtx); while (!q.empty()) q.pop(); }
};

// ============================================================
//  Cursor Engine
// ============================================================
class CursorEngine {
public:
    CursorEngine() = default;
    ~CursorEngine() { Stop(); }

    bool Initialize(int fps = 60);
    void Stop();
    void ShutdownFast();
    void LoadFrames(const std::vector<std::string>& dataUrls, const std::string& stateName);
    void SetState(const std::string& stateName);
    void SetHotspot(int x, int y);
    void SetScale(float scale);
    void HandleMouseMessage(WPARAM msg);

    Napi::Object GetStatus(Napi::Env env);

private:
    std::thread renderThread;
    std::atomic<bool> running{ false };
    std::atomic<float> mouseX{ 0 }, mouseY{ 0 };
    std::atomic<int> curHotX{ 0 }, curHotY{ 0 };
    std::atomic<float> curScale{ 1.0f };
    std::atomic<bool> cursorHidden{ false };

    CommandQueue cmdQueue;

    // Current animation state
    std::string currentState = "Default";
    int currentFrameIdx = 0;
    double lastFrameTime = 0.0;
    int currentFps = 60;
    int totalFrames = 0;

    // Texture atlas per state
    std::vector<SpriteFrame*> defaultFrames;
    std::vector<SpriteFrame*> leftClickFrames;
    std::vector<SpriteFrame*> rightClickFrames;

    // Currently active frames
    std::vector<SpriteFrame*>* activeFrames = nullptr;

    // DX11
    ID3D11Device* device = nullptr;
    ID3D11DeviceContext* context = nullptr;
    IDXGISwapChain1* swapChain = nullptr;
    ID3D11RenderTargetView* rtv = nullptr;
    ID3D11VertexShader* vertexShader = nullptr;
    ID3D11PixelShader* pixelShader = nullptr;
    ID3D11InputLayout* inputLayout = nullptr;
    ID3D11Buffer* vertexBuffer = nullptr;
    ID3D11SamplerState* samplerState = nullptr;
    ID3D11BlendState* blendState = nullptr;
    HWND overlayHwnd = nullptr;
    HHOOK mouseHook = nullptr;

    bool InitDX11(HWND hwnd, int width, int height);
    bool InitShaders();
    bool InitWIC();
    bool CreateSpriteTexture(const uint8_t* pixels, int w, int h, ID3D11ShaderResourceView** srv);
    bool DecodeBase64Png(const std::string& dataUrl, std::vector<uint8_t>& outPixels, int& outW, int& outH);
    std::vector<SpriteFrame*> LoadFramesForState(const std::vector<std::string>& dataUrls);
    void FreeFrames(std::vector<SpriteFrame*>& frames);

    void RenderThreadFunc();
    void RenderFrame(float mx, float my);
    void ProcessCommands();
    void SwitchStateNow(const std::string& stateName);
    void InstallMouseHook();
    void UninstallMouseHook();

    // RawInput
    void RegisterRawInput();
    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
    static LRESULT CALLBACK LowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam);
};

class CursorEngine;
static CursorEngine* g_overlayEngine = nullptr;

// ============================================================
//  WIC Factory (COM)
// ============================================================
IWICImagingFactory* g_wicFactory = nullptr;

bool CursorEngine::InitWIC() {
    if (g_wicFactory) return true;
    HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&g_wicFactory));
    return SUCCEEDED(hr);
}

// ============================================================
//  Base64 decode helper
// ============================================================
static const char b64table[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static int b64rev(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static std::vector<uint8_t> DecodeBase64(const std::string& s) {
    std::vector<uint8_t> out;
    out.reserve((s.size() * 3) / 4);
    int val = 0, valb = -8;
    for (char c : s) {
        if (c == '=') break;
        int v = b64rev(c);
        if (v < 0) continue;
        val = (val << 6) + v;
        valb += 6;
        if (valb >= 0) {
            out.push_back((uint8_t)((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

// ============================================================
//  PNG decode via WIC
// ============================================================
bool CursorEngine::DecodeBase64Png(const std::string& dataUrl,
    std::vector<uint8_t>& outPixels, int& outW, int& outH) {
    // Strip data:image/png;base64,
    auto pos = dataUrl.find("base64,");
    if (pos == std::string::npos) return false;
    auto b64 = dataUrl.substr(pos + 7);
    auto raw = DecodeBase64(b64);

    if (!g_wicFactory) return false;

    // Create stream from memory
    IWICStream* stream = nullptr;
    HRESULT hr = g_wicFactory->CreateStream(&stream);
    if (FAILED(hr)) return false;

    hr = stream->InitializeFromMemory(raw.data(), (DWORD)raw.size());
    if (FAILED(hr)) { stream->Release(); return false; }

    IWICBitmapDecoder* decoder = nullptr;
    hr = g_wicFactory->CreateDecoderFromStream(stream, nullptr, WICDecodeMetadataCacheOnLoad, &decoder);
    stream->Release();
    if (FAILED(hr)) return false;

    IWICBitmapFrameDecode* frame = nullptr;
    hr = decoder->GetFrame(0, &frame);
    if (FAILED(hr)) { decoder->Release(); return false; }

    UINT w, h;
    frame->GetSize(&w, &h);
    outW = (int)w; outH = (int)h;

    // Convert to 32bpp BGRA
    IWICFormatConverter* converter = nullptr;
    hr = g_wicFactory->CreateFormatConverter(&converter);
    if (FAILED(hr)) { frame->Release(); decoder->Release(); return false; }

    hr = converter->Initialize(frame, GUID_WICPixelFormat32bppBGRA,
        WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom);
    frame->Release();
    decoder->Release();
    if (FAILED(hr)) { converter->Release(); return false; }

    UINT stride = w * 4;
    UINT bufSize = stride * h;
    outPixels.resize(bufSize);
    hr = converter->CopyPixels(nullptr, stride, bufSize, outPixels.data());
    converter->Release();
    return SUCCEEDED(hr);
}

// ============================================================
//  Create DX11 texture from pixels
// ============================================================
bool CursorEngine::CreateSpriteTexture(const uint8_t* pixels, int w, int h,
    ID3D11ShaderResourceView** srv) {
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = w;
    td.Height = h;
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_DEFAULT;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA sd = {};
    sd.pSysMem = pixels;
    sd.SysMemPitch = w * 4;

    ID3D11Texture2D* tex = nullptr;
    HRESULT hr = device->CreateTexture2D(&td, &sd, &tex);
    if (FAILED(hr)) return false;

    D3D11_SHADER_RESOURCE_VIEW_DESC svd = {};
    svd.Format = td.Format;
    svd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    svd.Texture2D.MipLevels = 1;

    hr = device->CreateShaderResourceView(tex, &svd, srv);
    tex->Release();
    return SUCCEEDED(hr);
}

// ============================================================
//  Load frames for a state
// ============================================================
std::vector<SpriteFrame*> CursorEngine::LoadFramesForState(
    const std::vector<std::string>& dataUrls) {
    std::vector<SpriteFrame*> frames;
    for (const auto& url : dataUrls) {
        std::vector<uint8_t> pixels;
        int w, h;
        if (!DecodeBase64Png(url, pixels, w, h)) continue;

        auto* sf = new SpriteFrame();
        sf->width = w;
        sf->height = h;
        if (!CreateSpriteTexture(pixels.data(), w, h, &sf->srv)) {
            delete sf;
            continue;
        }
        frames.push_back(sf);
    }
    return frames;
}

// ============================================================
//  Free frames
// ============================================================
void CursorEngine::FreeFrames(std::vector<SpriteFrame*>& frames) {
    for (auto* f : frames) delete f;
    frames.clear();
}

// ============================================================
//  Window Procedure (static)
// ============================================================
LRESULT CALLBACK CursorEngine::WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_INPUT: {
        UINT dwSize = 0;
        GetRawInputData((HRAWINPUT)lParam, RID_INPUT, nullptr, &dwSize, sizeof(RAWINPUTHEADER));
        if (dwSize > 0) {
            std::vector<uint8_t> buf(dwSize);
            if (GetRawInputData((HRAWINPUT)lParam, RID_INPUT, buf.data(), &dwSize,
                sizeof(RAWINPUTHEADER)) == dwSize) {
                auto* raw = (RAWINPUT*)buf.data();
                if (raw->header.dwType == RIM_TYPEMOUSE) {
                    auto& mouse = raw->data.mouse;
                    if (g_overlayEngine) {
                        POINT pt;
                        GetCursorPos(&pt);
                        g_overlayEngine->mouseX.store((float)pt.x);
                        g_overlayEngine->mouseY.store((float)pt.y);
                    }
                }
            }
        }
        DefWindowProc(hwnd, msg, wParam, lParam);
        return 0;
    }
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProc(hwnd, msg, wParam, lParam);
}

// ============================================================
//  Register RawInput
// ============================================================
void CursorEngine::RegisterRawInput() {
    RAWINPUTDEVICE rid = {};
    rid.usUsagePage = 0x01;      // HID generic
    rid.usUsage = 0x02;          // Mouse
    rid.dwFlags = RIDEV_INPUTSINK;  // Capture even when not foreground
    rid.hwndTarget = overlayHwnd;
    RegisterRawInputDevices(&rid, 1, sizeof(rid));
}

void CursorEngine::InstallMouseHook() {
    if (mouseHook) return;
    mouseHook = SetWindowsHookExW(WH_MOUSE_LL, LowLevelMouseProc, GetModuleHandle(nullptr), 0);
    if (!mouseHook) LOG("SetWindowsHookExW(WH_MOUSE_LL) failed");
}

void CursorEngine::UninstallMouseHook() {
    if (!mouseHook) return;
    UnhookWindowsHookEx(mouseHook);
    mouseHook = nullptr;
}

void CursorEngine::HandleMouseMessage(WPARAM msg) {
    CursorCommand cmd;
    cmd.type = CursorCommand::SetState;

    if (msg == WM_LBUTTONDOWN) {
        cmd.stateName = "LeftClick";
    } else if (msg == WM_RBUTTONDOWN) {
        cmd.stateName = "RightClick";
    } else if (msg == WM_RBUTTONUP) {
        cmd.stateName = "Default";
    } else {
        return;
    }

    cmdQueue.Push(cmd);
}

LRESULT CALLBACK CursorEngine::LowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode >= 0 && g_overlayEngine) {
        g_overlayEngine->HandleMouseMessage(wParam);
    }
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

// ============================================================
//  Init DX11
// ============================================================
bool CursorEngine::InitDX11(HWND hwnd, int width, int height) {
    DXGI_SWAP_CHAIN_DESC1 scd = {};
    scd.Width = width;
    scd.Height = height;
    scd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    scd.SampleDesc.Count = 1;
    scd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    scd.BufferCount = 2;
    scd.SwapEffect = DXGI_SWAP_EFFECT_SEQUENTIAL;
    scd.Scaling = DXGI_SCALING_STRETCH;
    scd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;

    UINT createFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    D3D_FEATURE_LEVEL fl;
    D3D_FEATURE_LEVEL fls[] = { D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1 };

    IDXGIDevice* dxgiDev = nullptr;
    IDXGIAdapter* adapter = nullptr;
    IDXGIFactory2* factory = nullptr;

    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
        createFlags, fls, ARRAYSIZE(fls), D3D11_SDK_VERSION, &device, &fl, &context);
    if (FAILED(hr)) {
        LOG("D3D11 HW failed, trying WARP (software)");
        hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr,
            createFlags, fls, ARRAYSIZE(fls), D3D11_SDK_VERSION, &device, &fl, &context);
        if (FAILED(hr)) { LOG("D3D11 WARP also failed"); return false; }
    }

    hr = device->QueryInterface(&dxgiDev);
    if (FAILED(hr)) return false;

    hr = dxgiDev->GetAdapter(&adapter);
    if (FAILED(hr)) { dxgiDev->Release(); return false; }

    hr = adapter->GetParent(IID_PPV_ARGS(&factory));
    adapter->Release();
    dxgiDev->Release();
    if (FAILED(hr)) return false;

    hr = factory->CreateSwapChainForHwnd(device, hwnd, &scd, nullptr, nullptr, &swapChain);
    factory->Release();
    if (FAILED(hr)) return false;

    // Create render target
    ID3D11Texture2D* backBuf = nullptr;
    hr = swapChain->GetBuffer(0, IID_PPV_ARGS(&backBuf));
    if (FAILED(hr)) return false;

    hr = device->CreateRenderTargetView(backBuf, nullptr, &rtv);
    backBuf->Release();
    if (FAILED(hr)) return false;

    return true;
}

// ============================================================
//  HLSL Shaders
// ============================================================
static const char* vsCode = R"(
struct VSOut { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; };
VSOut main(float2 pos : POSITION, float2 uv : TEXCOORD0) {
    VSOut o; o.pos = float4(pos, 0, 1); o.uv = uv; return o;
}
)";

static const char* psCode = R"(
Texture2D tex : register(t0);
SamplerState sam : register(s0);
float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    return tex.Sample(sam, uv);
}
)";

// ============================================================
//  Init shaders
// ============================================================
bool CursorEngine::InitShaders() {
    ID3DBlob* vsBlob = nullptr;
    ID3DBlob* errBlob = nullptr;

    HRESULT hr = D3DCompile(vsCode, strlen(vsCode), "vs", nullptr, nullptr, "main", "vs_4_0",
        D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &vsBlob, &errBlob);
    if (FAILED(hr)) { if (errBlob) errBlob->Release(); return false; }
    if (errBlob) errBlob->Release();

    hr = device->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(),
        nullptr, &vertexShader);
    if (FAILED(hr)) { vsBlob->Release(); return false; }

    // Input layout
    D3D11_INPUT_ELEMENT_DESC layout[] = {
        {"POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0},
        {"TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 8, D3D11_INPUT_PER_VERTEX_DATA, 0},
    };
    hr = device->CreateInputLayout(layout, 2, vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(),
        &inputLayout);
    vsBlob->Release();
    if (FAILED(hr)) return false;

    // Pixel shader
    ID3DBlob* psBlob = nullptr;
    hr = D3DCompile(psCode, strlen(psCode), "ps", nullptr, nullptr, "main", "ps_4_0",
        D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &psBlob, &errBlob);
    if (FAILED(hr)) { if (errBlob) errBlob->Release(); return false; }
    if (errBlob) errBlob->Release();

    hr = device->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(),
        nullptr, &pixelShader);
    psBlob->Release();
    if (FAILED(hr)) return false;

    // Vertex buffer (4 vertices per sprite, dynamic for position updates)
    D3D11_BUFFER_DESC bd = {};
    bd.Usage = D3D11_USAGE_DYNAMIC;
    bd.ByteWidth = sizeof(float) * 4 * 16;  // 4 verts * 4 floats (pos+uv)
    bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
    bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;

    float verts[] = {
        -1,-1, 0,0,   1,-1, 1,0,   -1,1, 0,1,   1,1, 1,1
    };
    D3D11_SUBRESOURCE_DATA sd = { verts, 0, 0 };
    hr = device->CreateBuffer(&bd, &sd, &vertexBuffer);
    if (FAILED(hr)) return false;

    // Sampler (point filtering for crisp pixels)
    D3D11_SAMPLER_DESC samp = {};
    samp.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
    samp.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
    samp.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
    hr = device->CreateSamplerState(&samp, &samplerState);
    if (FAILED(hr)) return false;

    // Blend state (premultiplied alpha)
    D3D11_BLEND_DESC bsd = {};
    bsd.RenderTarget[0].BlendEnable = TRUE;
    bsd.RenderTarget[0].SrcBlend = D3D11_BLEND_ONE;
    bsd.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bsd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
    bsd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bsd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    bsd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
    bsd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    hr = device->CreateBlendState(&bsd, &blendState);
    if (FAILED(hr)) return false;

    return true;
}

// ============================================================
//  Process commands from main thread
// ============================================================
void CursorEngine::ProcessCommands() {
    CursorCommand cmd;
    while (cmdQueue.Pop(cmd)) {
        switch (cmd.type) {
        case CursorCommand::LoadFrames: {
            LOG(("LoadFrames: state=" + cmd.stateName + " count=" + std::to_string(cmd.frameDataUrls.size())).c_str());
            auto frames = LoadFramesForState(cmd.frameDataUrls);
            LOG(("  decoded " + std::to_string(frames.size()) + " frames").c_str());
            if (cmd.stateName == "Default") {
                FreeFrames(defaultFrames);
                defaultFrames = std::move(frames);
            } else if (cmd.stateName == "LeftClick") {
                FreeFrames(leftClickFrames);
                leftClickFrames = std::move(frames);
            } else if (cmd.stateName == "RightClick") {
                FreeFrames(rightClickFrames);
                rightClickFrames = std::move(frames);
            }
            // Update active frames
            if (currentState == cmd.stateName || activeFrames == nullptr) {
                if (cmd.stateName == "Default") activeFrames = &defaultFrames;
                else if (cmd.stateName == "LeftClick") activeFrames = &leftClickFrames;
                else activeFrames = &rightClickFrames;
                currentFrameIdx = 0;
                lastFrameTime = 0.0;
                totalFrames = activeFrames ? (int)activeFrames->size() : 0;
            }
            break;
        }
        case CursorCommand::SetState: {
            SwitchStateNow(cmd.stateName);
            break;
        }
        case CursorCommand::SetHotspot:
            curHotX.store(cmd.hotX);
            curHotY.store(cmd.hotY);
            break;
        case CursorCommand::SetScale:
            curScale.store(cmd.scaleVal);
            break;
        case CursorCommand::Stop:
            running.store(false);
            break;
        case CursorCommand::ShowCursor:
            ShowCursor(cmd.type == CursorCommand::ShowCursor);
            break;
        }
    }
}

void CursorEngine::SwitchStateNow(const std::string& stateName) {
    std::vector<SpriteFrame*>* targetFrames = &defaultFrames;
    std::string resolvedState = stateName;

    if (stateName == "LeftClick") targetFrames = &leftClickFrames;
    else if (stateName == "RightClick") targetFrames = &rightClickFrames;

    if (!targetFrames || targetFrames->empty()) {
        targetFrames = &defaultFrames;
        resolvedState = "Default";
    }

    currentState = resolvedState;
    activeFrames = targetFrames;
    currentFrameIdx = 0;
    lastFrameTime = 0.0;
    totalFrames = activeFrames ? (int)activeFrames->size() : 0;
}

// ============================================================
//  Render one frame
// ============================================================
void CursorEngine::RenderFrame(float mx, float my) {
    if (!context || !swapChain || !rtv || !activeFrames || activeFrames->empty()) return;

    float s = curScale.load();
    int hotX = curHotX.load();
    int hotY = curHotY.load();

    auto* frame = (*activeFrames)[currentFrameIdx % activeFrames->size()];
    if (!frame || !frame->srv) return;

    // Sprite dimensions
    float sw = frame->width * s;
    float sh = frame->height * s;

    // Screen dimensions (need swap chain desc)
    DXGI_SWAP_CHAIN_DESC1 scd;
    swapChain->GetDesc1(&scd);
    float screenW = (float)scd.Width;
    float screenH = (float)scd.Height;

    // Convert screen coords to NDC
    float ndcX = (mx - hotX * s) / screenW * 2.0f - 1.0f;
    float ndcY = 1.0f - (my - hotY * s) / screenH * 2.0f;

    float ndcW = (sw / screenW) * 2.0f;
    float ndcH = (sh / screenH) * 2.0f;

    // Update vertex buffer
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (SUCCEEDED(context->Map(vertexBuffer, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
        float* v = (float*)mapped.pData;
        v[0] = ndcX; v[1] = ndcY + ndcH; v[2] = 0; v[3] = 0;         // TL
        v[4] = ndcX + ndcW; v[5] = ndcY + ndcH; v[6] = 1; v[7] = 0;   // TR
        v[8] = ndcX; v[9] = ndcY; v[10] = 0; v[11] = 1;               // BL
        v[12] = ndcX + ndcW; v[13] = ndcY; v[14] = 1; v[15] = 1;      // BR
        context->Unmap(vertexBuffer, 0);
    }

    // Clear to transparent
    float clearColor[4] = { 0,0,0,0 };
    context->ClearRenderTargetView(rtv, clearColor);

    // Set states
    context->OMSetRenderTargets(1, &rtv, nullptr);
    context->OMSetBlendState(blendState, nullptr, 0xFFFFFFFF);
    context->VSSetShader(vertexShader, nullptr, 0);
    context->PSSetShader(pixelShader, nullptr, 0);
    context->IASetInputLayout(inputLayout);
    context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);

    UINT stride = 16, offset = 0;
    context->IASetVertexBuffers(0, 1, &vertexBuffer, &stride, &offset);

    // Draw cursor sprite if available
    if (frame->srv) {
        context->PSSetShaderResources(0, 1, &frame->srv);
        context->PSSetSamplers(0, 1, &samplerState);
        context->Draw(4, 0);
    }

    // Keep VSync enabled. Some GPU drivers are sensitive to unsynchronized overlay presents.
    swapChain->Present(1, 0);
}

// ============================================================
//  Render thread
// ============================================================
void CursorEngine::RenderThreadFunc() {
    LOG("RenderThreadFunc started");
    // COM init (required by WIC for PNG decode)
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    // Register window class
    const wchar_t CLASS_NAME[] = L"TeeWeeCursorOverlay";

    WNDCLASS wc = {};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = GetModuleHandle(nullptr);
    wc.lpszClassName = CLASS_NAME;
    RegisterClass(&wc);

    int screenW = GetSystemMetrics(SM_CXSCREEN);
    int screenH = GetSystemMetrics(SM_CYSCREEN);

    // Create transparent overlay window (no WS_EX_LAYERED — use DWM transparency)
    overlayHwnd = CreateWindowEx(
        WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_LAYERED,
        CLASS_NAME, L"TeeWeeCursorOverlay",
        WS_POPUP,
        0, 0, screenW, screenH,
        nullptr, nullptr, wc.hInstance, nullptr
    );

    if (!overlayHwnd) {
        running.store(false);
        return;
    }

    // Enable per-pixel alpha via DWM (ACCENT_ENABLE_TRANSPARENT)
    // Only needed on Win8+, silently ignored on older systems
    { HMODULE hUser2 = GetModuleHandleW(L"user32.dll");
    if (hUser2) {
        using SWCAFunc = BOOL(WINAPI*)(HWND, void*, ULONG);
        auto fnSWCA = (SWCAFunc)GetProcAddress(hUser2, "SetWindowCompositionAttribute");
        if (fnSWCA) {
            struct ACCENTPOLICY { int naState; int nFlags; int nColor; int nAnimationId; };
            struct WINCOMPATTR { int nAttribute; void* pData; ULONG dataSize; };
            ACCENTPOLICY policy = { 3, 0, 0, 0 }; // ACCENT_ENABLE_TRANSPARENT
            WINCOMPATTR attr = { 19, &policy, sizeof(policy) }; // WCA_ACCENT_POLICY
            fnSWCA(overlayHwnd, &attr, sizeof(attr));
        }
    } }

    // Keep WS_EX_LAYERED but DON'T call SetLayeredWindowAttributes —
    // DXGI alpha mode handles per-pixel transparency instead.

    // Initialize DX11
    if (!InitDX11(overlayHwnd, screenW, screenH)) {
        LOG("InitDX11 failed");
        DestroyWindow(overlayHwnd);
        overlayHwnd = nullptr;
        running.store(false);
        return;
    }
    LOG("DX11 init OK");

    if (!InitShaders()) {
        LOG("InitShaders failed");
        running.store(false);
        return;
    }
    LOG("Shaders OK");

    InitWIC();
    RegisterRawInput();
    InstallMouseHook();

    // Show overlay
    ShowWindow(overlayHwnd, SW_SHOW);
    LOG("Window shown");

    // Hide system cursor (with safety limit)
    for (int i = 0; i < 100; i++) { if (ShowCursor(FALSE) < 0) break; }
    LOG("Cursor hidden, entering render loop");

    // Message pump + render loop
    MSG msg = {};
    LARGE_INTEGER freq, lastTime, lastAnimTime;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&lastTime);
    lastAnimTime = lastTime;

    double frameInterval = 1.0 / currentFps;
    constexpr double renderInterval = 1.0 / 120.0;

    while (running.load()) {
        // Process Windows messages
        while (PeekMessage(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessage(&msg);
            if (msg.message == WM_QUIT) {
                running.store(false);
                break;
            }
        }
        if (!running.load()) break;

        // Process commands from main thread
        ProcessCommands();

        // Frame timing
        LARGE_INTEGER now;
        QueryPerformanceCounter(&now);
        double elapsed = (double)(now.QuadPart - lastTime.QuadPart) / freq.QuadPart;
        double animElapsed = (double)(now.QuadPart - lastAnimTime.QuadPart) / freq.QuadPart;

        if (elapsed >= renderInterval) {
            lastTime = now;

            POINT pt;
            if (GetCursorPos(&pt)) {
                mouseX.store((float)pt.x);
                mouseY.store((float)pt.y);
            }

            if (activeFrames && !activeFrames->empty()) {
                int total = (int)activeFrames->size();
                if (total > 1 && animElapsed >= frameInterval) {
                    lastAnimTime = now;
                    if (currentState == "RightClick" && currentFrameIdx >= total - 1) {
                        currentFrameIdx = total - 1;
                    } else if (currentState == "LeftClick" && currentFrameIdx >= total - 1) {
                        SwitchStateNow("Default");
                    } else {
                        currentFrameIdx = (currentFrameIdx + 1) % total;
                    }
                }
                RenderFrame(mouseX.load(), mouseY.load());
            }
        } else {
            // Sleep small amount to avoid 100% CPU
            DWORD sleepMs = (DWORD)((renderInterval - elapsed) * 1000.0 * 0.9);
            if (sleepMs > 0 && sleepMs < 16) {
                Sleep(sleepMs);
            }
        }
    }

    // Cleanup
    UninstallMouseHook();
    if (rtv) { rtv->Release(); rtv = nullptr; }
    if (swapChain) { swapChain->Release(); swapChain = nullptr; }
    if (context) { context->Release(); context = nullptr; }
    if (device) { device->Release(); device = nullptr; }
    if (overlayHwnd) { DestroyWindow(overlayHwnd); overlayHwnd = nullptr; }

    // Show system cursor again
    for (int i = 0; i < 100; i++) { if (ShowCursor(TRUE) >= 0) break; }
    LOG("Cursor restored");

    // Restore system cursor
    HMODULE hUser = GetModuleHandle(L"user32.dll");
    if (hUser) {
        fnSystemParametersInfo = (SystemParametersInfoFunc)GetProcAddress(hUser, "SystemParametersInfoW");
        if (fnSystemParametersInfo) {
            fnSystemParametersInfo(0x0057, 0, nullptr, 0);  // SPI_SETCURSORS
        }
    }
}

// ============================================================
//  Public API
// ============================================================
bool CursorEngine::Initialize(int fps) {
    if (running.load()) return false;
    currentFps = (std::max)(fps, 1);
    running.store(true);
    renderThread = std::thread(&CursorEngine::RenderThreadFunc, this);
    return true;
}

void CursorEngine::Stop() {
    if (!running.load() && !renderThread.joinable()) return;
    running.store(false);
    cmdQueue.Push({ CursorCommand::Stop });
    if (overlayHwnd) {
        PostMessage(overlayHwnd, WM_CLOSE, 0, 0);
    }
    if (renderThread.joinable()) renderThread.join();
    FreeFrames(defaultFrames);
    FreeFrames(leftClickFrames);
    FreeFrames(rightClickFrames);
    activeFrames = nullptr;
}

void CursorEngine::ShutdownFast() {
    running.store(false);
    for (int i = 0; i < 100; i++) { if (ShowCursor(TRUE) >= 0) break; }
    HMODULE hUser = GetModuleHandle(L"user32.dll");
    if (hUser) {
        fnSystemParametersInfo = (SystemParametersInfoFunc)GetProcAddress(hUser, "SystemParametersInfoW");
        if (fnSystemParametersInfo) {
            fnSystemParametersInfo(0x0057, 0, nullptr, 0);
        }
    }
}

void CursorEngine::LoadFrames(const std::vector<std::string>& dataUrls, const std::string& stateName) {
    cmdQueue.Push({ CursorCommand::LoadFrames, dataUrls, stateName });
}

void CursorEngine::SetState(const std::string& stateName) {
    cmdQueue.Push({ CursorCommand::SetState, {}, stateName });
}

void CursorEngine::SetHotspot(int x, int y) {
    CursorCommand cmd;
    cmd.type = CursorCommand::SetHotspot;
    cmd.hotX = x;
    cmd.hotY = y;
    cmdQueue.Push(cmd);
}

void CursorEngine::SetScale(float scale) {
    cmdQueue.Push({ CursorCommand::SetScale, {}, "", 0, 0, scale });
}

Napi::Object CursorEngine::GetStatus(Napi::Env env) {
    auto obj = Napi::Object::New(env);
    obj.Set("running", running.load());
    obj.Set("state", currentState);
    obj.Set("frameIdx", currentFrameIdx);
    obj.Set("totalFrames", totalFrames);
    obj.Set("mouseX", mouseX.load());
    obj.Set("mouseY", mouseY.load());
    obj.Set("hotX", curHotX.load());
    obj.Set("hotY", curHotY.load());
    obj.Set("scale", curScale.load());
    return obj;
}

// ============================================================
//  N-API Bindings (global engine, no wrap)
// ============================================================
napi_value StartEngine(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    int fps = 60;
    if (argc >= 1) napi_get_value_int32(env, argv[0], &fps);

    if (g_overlayEngine) { g_overlayEngine->Stop(); delete g_overlayEngine; }
    g_overlayEngine = new CursorEngine();
    bool ok = g_overlayEngine->Initialize(fps);

    napi_value result;
    napi_get_boolean(env, ok, &result);
    return result;
}

napi_value StopEngine(napi_env env, napi_callback_info info) {
    if (g_overlayEngine) { g_overlayEngine->Stop(); delete g_overlayEngine; g_overlayEngine = nullptr; }
    napi_value r; napi_get_undefined(env, &r); return r;
}

napi_value ShutdownFast(napi_env env, napi_callback_info info) {
    if (g_overlayEngine) { g_overlayEngine->ShutdownFast(); }
    napi_value r; napi_get_undefined(env, &r); return r;
}

napi_value LoadFrames(napi_env env, napi_callback_info info) {
    if (!g_overlayEngine) { napi_value r; napi_get_undefined(env, &r); return r; }
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 2) { napi_value r; napi_get_undefined(env, &r); return r; }

    auto framesVal = Napi::Value(env, argv[0]);
    auto stateVal = Napi::Value(env, argv[1]);
    if (!framesVal.IsArray() || !stateVal.IsString()) {
        return Napi::Value::From(env, false);
    }

    auto arr = framesVal.As<Napi::Array>();
    std::string stateName = stateVal.As<Napi::String>().Utf8Value();

    std::vector<std::string> dataUrls;
    for (uint32_t i = 0; i < arr.Length(); i++) {
        auto val = arr.Get(i);
        if (val.IsString()) dataUrls.push_back(val.As<Napi::String>().Utf8Value());
    }

    g_overlayEngine->LoadFrames(dataUrls, stateName);
    return Napi::Value::From(env, true);
}

napi_value SetState(napi_env env, napi_callback_info info) {
    if (!g_overlayEngine) { napi_value r; napi_get_undefined(env, &r); return r; }
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 1) { napi_value r; napi_get_undefined(env, &r); return r; }
    std::string state = Napi::Value(env, argv[0]).As<Napi::String>().Utf8Value();
    g_overlayEngine->SetState(state);
    napi_value r; napi_get_undefined(env, &r); return r;
}

napi_value SetHotspot(napi_env env, napi_callback_info info) {
    if (!g_overlayEngine) { napi_value r; napi_get_undefined(env, &r); return r; }
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 2) { napi_value r; napi_get_undefined(env, &r); return r; }
    int x, y;
    napi_get_value_int32(env, argv[0], &x);
    napi_get_value_int32(env, argv[1], &y);
    g_overlayEngine->SetHotspot(x, y);
    napi_value r; napi_get_undefined(env, &r); return r;
}

napi_value SetScale(napi_env env, napi_callback_info info) {
    if (!g_overlayEngine) { napi_value r; napi_get_undefined(env, &r); return r; }
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 1) { napi_value r; napi_get_undefined(env, &r); return r; }
    double scale;
    napi_get_value_double(env, argv[0], &scale);
    g_overlayEngine->SetScale((float)scale);
    napi_value r; napi_get_undefined(env, &r); return r;
}

napi_value GetStatus(napi_env env, napi_callback_info info) {
    if (!g_overlayEngine) { auto o = Napi::Object::New(env); o.Set("running", false); return o; }
    return g_overlayEngine->GetStatus(env);
}

// ============================================================
//  Module Init (raw N-API to avoid template issues)
// ============================================================
struct FuncEntry { const char* name; napi_callback func; };
static FuncEntry g_funcs[] = {
    {"start", StartEngine},
    {"stop", StopEngine},
    {"shutdownFast", ShutdownFast},
    {"loadFrames", LoadFrames},
    {"setState", SetState},
    {"setHotspot", SetHotspot},
    {"setScale", SetScale},
    {"getStatus", GetStatus},
};

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    for (auto& f : g_funcs) {
        napi_value fn;
        napi_create_function(env, f.name, NAPI_AUTO_LENGTH, f.func, nullptr, &fn);
        napi_set_named_property(env, exports, f.name, fn);
    }
    return exports;
}

NODE_API_MODULE(NODE_GYP_MODULE_NAME, Init)
