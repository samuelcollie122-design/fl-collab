// flmidi: creates a virtual MIDI port named "FL Collab" (using the teVirtualMIDI driver that
// comes with loopMIDI) so the FL Collab script inside FL Studio can talk to the app.
//
//   FL Studio  --(MIDI out to "FL Collab")-->  flmidi  --stdout: "SYSEX <hex>\n"-->  app
//   app  --stdin: "SEND <hex>\n"-->  flmidi  --(MIDI in from "FL Collab")-->  FL Studio
//
// Exit codes: 0 stdin closed, 3 driver missing / port could not be created.
#include <windows.h>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

typedef struct _VM_MIDI_PORT VM_MIDI_PORT, *LPVM_MIDI_PORT;
typedef void(CALLBACK* LPVM_MIDI_DATA_CB)(LPVM_MIDI_PORT, LPBYTE, DWORD, DWORD_PTR);
typedef LPVM_MIDI_PORT(CALLBACK* CreatePortEx2Fn)(LPCWSTR, LPVM_MIDI_DATA_CB, DWORD_PTR, DWORD, DWORD);
typedef void(CALLBACK* ClosePortFn)(LPVM_MIDI_PORT);
typedef BOOL(CALLBACK* SendDataFn)(LPVM_MIDI_PORT, LPBYTE, DWORD);
typedef LPCWSTR(CALLBACK* DriverVersionFn)(PWORD, PWORD, PWORD, PWORD);

static const DWORD TE_VM_FLAGS_PARSE_RX = 1; // deliver whole MIDI messages (incl. complete SysEx)
static const DWORD MAX_SYSEX = 65535;
static std::mutex outLock;

static void CALLBACK onData(LPVM_MIDI_PORT, LPBYTE data, DWORD len, DWORD_PTR)
{
    if (!data || !len) return; // len 0 = port closed by driver
    static const char* hex = "0123456789abcdef";
    std::string line = "SYSEX ";
    line.reserve(6 + len * 2 + 1);
    for (DWORD i = 0; i < len; ++i)
    {
        line += hex[data[i] >> 4];
        line += hex[data[i] & 15];
    }
    line += '\n';
    std::lock_guard<std::mutex> g(outLock);
    fwrite(line.data(), 1, line.size(), stdout);
    fflush(stdout);
}

int wmain(int argc, wchar_t** argv)
{
    const wchar_t* name = L"FL Collab";
    for (int i = 1; i + 1 < argc; ++i)
        if (!wcscmp(argv[i], L"--name")) name = argv[++i];

    HMODULE dll = LoadLibraryW(L"teVirtualMIDI64.dll");
    if (!dll)
    {
        fprintf(stderr, "flmidi: loopMIDI's virtual MIDI driver is not installed (get loopMIDI from tobias-erichsen.de)\n");
        return 3;
    }
    auto createPort = (CreatePortEx2Fn)GetProcAddress(dll, "virtualMIDICreatePortEx2");
    auto closePort = (ClosePortFn)GetProcAddress(dll, "virtualMIDIClosePort");
    auto sendData = (SendDataFn)GetProcAddress(dll, "virtualMIDISendData");
    if (!createPort || !closePort || !sendData)
    {
        fprintf(stderr, "flmidi: teVirtualMIDI driver is too old\n");
        return 3;
    }

    LPVM_MIDI_PORT port = createPort(name, onData, 0, MAX_SYSEX, TE_VM_FLAGS_PARSE_RX);
    if (!port)
    {
        fprintf(stderr, "flmidi: could not create the \"%ls\" MIDI port (error %lu; is it already open?)\n", name, GetLastError());
        return 3;
    }
    {
        std::lock_guard<std::mutex> g(outLock);
        printf("READY\n");
        fflush(stdout);
    }

    // Commands from the app on stdin.
    char buf[1 << 17];
    while (fgets(buf, sizeof(buf), stdin))
    {
        if (strncmp(buf, "SEND ", 5) != 0) continue;
        std::vector<BYTE> bytes;
        for (const char* p = buf + 5; p[0] && p[1] && p[0] != '\n' && p[0] != '\r'; p += 2)
        {
            auto v = [](char c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; };
            bytes.push_back((BYTE)((v(p[0]) << 4) | v(p[1])));
        }
        if (!bytes.empty()) sendData(port, bytes.data(), (DWORD)bytes.size());
    }

    closePort(port);
    return 0;
}
