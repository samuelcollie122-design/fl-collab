// flcapture: records only one program's audio (and its child processes) using Windows'
// per-process loopback (Windows 10 build 20348+ / Windows 11), and sends it to the
// FL Collab app over TCP in the same format as the Stream Out plugin.
//
// Usage: flcapture --pid <process id> [--port 47820]
// Exit codes: 0 target exited, 2 bad args, 3 audio capture failed, 4 app connection lost/failed
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <wrl/implements.h>
#include <cstdio>
#include <cstdint>
#include <cwchar>
#include <vector>

using Microsoft::WRL::ComPtr;
using namespace Microsoft::WRL;

class ActivationHandler
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler>
{
public:
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HRESULT result = E_FAIL;
    ComPtr<IAudioClient> client;

    ~ActivationHandler() { CloseHandle(done); }

    STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override
    {
        HRESULT hrActivate = E_FAIL;
        ComPtr<IUnknown> unk;
        result = op->GetActivateResult(&hrActivate, &unk);
        if (SUCCEEDED(result)) result = hrActivate;
        if (SUCCEEDED(result)) result = unk.As(&client);
        SetEvent(done);
        return S_OK;
    }
};

static void fail(int code, const char* what, HRESULT hr = S_OK)
{
    if (hr != S_OK) std::fprintf(stderr, "flcapture: %s (0x%08lx)\n", what, (unsigned long)hr);
    else std::fprintf(stderr, "flcapture: %s\n", what);
    std::exit(code);
}

static bool sendAll(SOCKET s, const char* p, int len)
{
    while (len > 0)
    {
        int n = send(s, p, len, 0);
        if (n <= 0) return false;
        p += n;
        len -= n;
    }
    return true;
}

int wmain(int argc, wchar_t** argv)
{
    DWORD pid = 0;
    int port = 47820;
    for (int i = 1; i + 1 < argc; ++i)
    {
        if (!wcscmp(argv[i], L"--pid")) pid = (DWORD)_wtoi(argv[++i]);
        else if (!wcscmp(argv[i], L"--port")) port = _wtoi(argv[++i]);
    }
    if (!pid) fail(2, "usage: flcapture --pid <pid> [--port 47820]");

    HANDLE target = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!target) fail(3, "target process not found");

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) fail(3, "CoInitializeEx failed", hr);

    // 1. Ask Windows for a loopback client that hears only the target process tree.
    AUDIOCLIENT_ACTIVATION_PARAMS params = {};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = pid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT pv = {};
    pv.vt = VT_BLOB;
    pv.blob.cbSize = sizeof(params);
    pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

    ComPtr<ActivationHandler> handler = Make<ActivationHandler>();
    ComPtr<IActivateAudioInterfaceAsyncOperation> op;
    hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &pv,
                                     handler.Get(), &op);
    if (FAILED(hr)) fail(3, "ActivateAudioInterfaceAsync failed (needs Windows 10 20348+ or Windows 11)", hr);
    WaitForSingleObject(handler->done, INFINITE);
    if (FAILED(handler->result)) fail(3, "could not activate process loopback", handler->result);
    ComPtr<IAudioClient> client = handler->client;

    // 2. Process loopback needs an explicit format: 48 kHz stereo float.
    const int sampleRate = 48000, channels = 2;
    WAVEFORMATEX wf = {};
    wf.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
    wf.nChannels = channels;
    wf.nSamplesPerSec = sampleRate;
    wf.wBitsPerSample = 32;
    wf.nBlockAlign = (WORD)(channels * 4);
    wf.nAvgBytesPerSec = sampleRate * wf.nBlockAlign;
    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
                                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                            200000 /* 20 ms */, 0, &wf, nullptr);
    if (FAILED(hr)) fail(3, "IAudioClient::Initialize failed", hr);

    HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    client->SetEventHandle(ready);
    ComPtr<IAudioCaptureClient> capture;
    hr = client->GetService(IID_PPV_ARGS(&capture));
    if (FAILED(hr)) fail(3, "GetService(IAudioCaptureClient) failed", hr);

    // 3. Connect to the app.
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons((u_short)port);
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    if (connect(s, (sockaddr*)&addr, sizeof(addr)) != 0) fail(4, "could not connect to the FL Collab app");
    BOOL nodelay = TRUE;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, (const char*)&nodelay, sizeof(nodelay));

    char header[12] = {'F', 'L', 'C', 'A', 1, 2};
    uint16_t ch16 = channels;
    uint32_t sr32 = sampleRate;
    memcpy(header + 6, &ch16, 2);
    memcpy(header + 8, &sr32, 4);
    if (!sendAll(s, header, sizeof(header))) fail(4, "lost connection to the app");

    hr = client->Start();
    if (FAILED(hr)) fail(3, "IAudioClient::Start failed", hr);
    std::fprintf(stderr, "flcapture: capturing pid %lu\n", (unsigned long)pid);

    // 4. Pump audio until the target exits or the app goes away.
    std::vector<char> silence;
    for (;;)
    {
        if (WaitForSingleObject(target, 0) == WAIT_OBJECT_0) break;
        WaitForSingleObject(ready, 200);
        UINT32 packet = 0;
        while (SUCCEEDED(capture->GetNextPacketSize(&packet)) && packet > 0)
        {
            BYTE* data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            if (FAILED(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) break;
            const int bytes = (int)(frames * wf.nBlockAlign);
            const char* p = (const char*)data;
            if (flags & AUDCLNT_BUFFERFLAGS_SILENT)
            {
                silence.assign((size_t)bytes, 0);
                p = silence.data();
            }
            const bool ok = sendAll(s, p, bytes);
            capture->ReleaseBuffer(frames);
            if (!ok) fail(4, "lost connection to the app");
        }
    }

    client->Stop();
    closesocket(s);
    WSACleanup();
    CoUninitialize();
    return 0;
}
