#include "inspection.h"
#include "broker.h"

int wmain(int argc, wchar_t** argv) {
    using namespace tl;
    bool interact = argc == 4 && Text(argv[3]) == L"--interaction";
    bool managed = argc == 4 && Text(argv[3]) == L"--managed";
    if (argc != 3 && !interact && !managed) return 2;
    DWORD owner = wcstoul(argv[2], nullptr, 10);
    if (!owner) return 2;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    init_apartment(apartment_type::multi_threaded);
    Reader input{GetStdHandle(STD_INPUT_HANDLE)};
    std::string line;
    if (Text(argv[1]) == L"--worker") {
        // Only the dedicated MTA worker calls UI Automation or graphics APIs.
        Inspection inspector(owner, interact, managed);
        while (input.line(line, maxRequest)) reply(respond(inspector, line));
        return 0;
    }
    if (Text(argv[1]) != L"--owner-pid") return 2;
    handle parent{OpenProcess(SYNCHRONIZE, FALSE, owner)};
    if (!parent) return 2;
    Broker broker(owner, interact, managed);
    std::thread(&Broker::watch, &broker, parent.get()).detach();
    std::thread(&Broker::serve, &broker).detach();
    while (input.line(line, maxRequest)) broker.dispatch(line);
    // Exit closes our sole Job handle, including when a provider is hung.
    ExitProcess(0);
}
