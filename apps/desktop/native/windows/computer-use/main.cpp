#include "inspection.h"
#include "broker.h"

int wmain(int argc, wchar_t** argv) {
    using namespace tl;
    bool launch = argc >= 4 && Text(argv[argc-1]) == L"--launch";
    if (launch) --argc;
    // Managed brokers can start with the foreground gate closed while
    // retaining the same worker's opaque window IDs across setting changes.
    bool gated = argc == 5 && Text(argv[1]) == L"--owner-pid" &&
                 Text(argv[3]) == L"--foreground" &&
                 (Text(argv[4]) == L"--managed" || Text(argv[4]) == L"--interaction");
    bool fg = gated || (argc == 4 && Text(argv[3]) == L"--foreground");
    bool interact = gated ? Text(argv[4]) == L"--interaction" :
                    fg || (argc == 4 && Text(argv[3]) == L"--interaction");
    bool managed = gated || (argc == 4 && Text(argv[3]) == L"--managed");
    bool dormant = argc == 4 && Text(argv[1]) == L"--worker" && Text(argv[3]) == L"--foreground-off";
    if (argc != 3 && !interact && !managed && !dormant) return 2;
    DWORD owner = wcstoul(argv[2], nullptr, 10);
    if (!owner) return 2;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    init_apartment(apartment_type::multi_threaded);
    Reader input{GetStdHandle(STD_INPUT_HANDLE)};
    std::string line;
    if (Text(argv[1]) == L"--worker") {
        // Only the dedicated MTA worker calls UI Automation or graphics APIs.
        Inspection inspector(owner, interact, managed || dormant, fg || dormant, launch);
        publishTarget = [](HWND hwnd, std::optional<POINT> point) {
            Object event;
            put(event, L"hwnd", std::to_wstring(reinterpret_cast<UINT_PTR>(hwnd)));
            if (point) coordinates(event, *point);
            if (!writeLine(GetStdHandle(STD_OUTPUT_HANDLE), "@" + to_string(event.Stringify()))) exitHelper(1);
        };
        while (input.line(line, maxRequest)) reply(respond(inspector, line));
        return 0;
    }
    if (Text(argv[1]) != L"--owner-pid") return 2;
    handle parent{OpenProcess(SYNCHRONIZE, FALSE, owner)};
    if (!parent) return 2;
    Broker broker(owner, interact, managed, fg, launch);
    if (gated) broker.foregroundEnabled = false;
    brokerInput = &broker.input;
    std::thread(&Broker::watch, &broker, parent.get()).detach();
    std::thread(&Broker::serve, &broker).detach();
    while (input.line(line, maxRequest)) broker.dispatch(line);
    // Exit closes our sole Job handle, including when a provider is hung.
    exitHelper(0);
}
