// Included inside tests.cpp's anonymous namespace after the Win32 fixtures.
Batch injected;
UINT accept = 4;
UINT WINAPI fakeInput(UINT count, INPUT* events, int size) {
    require(size == sizeof(INPUT), "INPUT size");
    auto n = std::min(count, accept);
    accept = 4;
    injected.insert(injected.end(), events, events + n);
    return n;
}
void landingTests() {
    Bounds b{-200, -100, 200, 100, 144};
    POINT target{-50, -40};
    int checks = 0;
    auto result = waitForCursor(target, b, [&]{ ++checks; }, [&](POINT* point) {
        *point = checks == 1 ? POINT{-52, -40} : POINT{-49, -41};
        return true;
    });
    require(checks == 2 && result.x == -49 && result.y == -41, "wait for actual rounded position");
    fails(L"WINDOW_OCCLUDED", [&]{
        waitForCursor({-1, -1}, b, []{}, [](POINT* cursor){ *cursor = {0, -1}; return true; });
    });
    fails(L"WINDOW_OCCLUDED", [&]{
        waitForCursor({-200, -100}, b, []{}, [](POINT* cursor){ *cursor = {-200, -101}; return true; });
    });
    checks = 0;
    fails(L"USER_TOOK_CONTROL", [&]{
        waitForCursor(target, b, [&]{ if (++checks == 2) throw takeover; },
                     [](POINT* cursor){ *cursor = {-60, -40}; return true; });
    });
}

void selectionTests() {
    auto caret = editSelection(MAKELONG(3, 3), 5);
    auto partial = editSelection(MAKELONG(0, 3), 5);
    auto full = editSelection(MAKELONG(0, 5), 5);
    require(caret == Selection::caret && partial == Selection::partial &&
            full == Selection::full, "classify selections");
    verifySelection(caret, false, false);
    verifySelection(full, true, true);
    fails(L"UNSUPPORTED_ACTION", [&]{ verifySelection(partial, false, false); });
    fails(L"UNSUPPORTED_ACTION", [&]{ verifySelection(full, false, false); });
    fails(L"UNSUPPORTED_ACTION", []{ editSelection(MAKELONG(0, 6), 5); });
    fails(L"UNSUPPORTED_ACTION", []{ textSelection(nullptr); });
    int checks = 0;
    waitForSelection([&]{ ++checks; }, [&]{
        verifySelection(checks == 1 ? caret : checks == 2 ? partial : full, true, true);
    });
    require(checks == 3, "wait for complete selection");
    fails(L"STALE_SNAPSHOT", [&]{
        waitForSelection([]{}, [&]{ verifySelection(partial, true, true); });
    });
    checks = 0;
    fails(L"ABORTED", [&]{
        waitForSelection([&]{ if (++checks == 2) throw cancelled; },
                         [&]{ verifySelection(caret, true, true); });
    });

    // Exercise both the Win32 and UIA paths without sending real input.
    Controls controls;
    auto edit = controls.child(Edit);
    require(SetWindowTextW(edit, L"hello"), "set selection fixture");
    auto client = automation();
    Element element;
    check_hresult(client->ElementFromHandle(edit, element.put()));
    auto text = pattern<IUIAutomationTextPattern>(element.get(), UIA_TextPatternId);
    for (auto [end, expected] : {std::pair{0, caret}, std::pair{3, partial}, std::pair{5, full}}) {
        SendMessageW(edit, EM_SETSEL, 0, end);
        require(currentSelection(element.get(), edit, 5) == expected, "native edit selection");
        if (text) require(textSelection(text.get()) == expected, "UIA selection endpoints");
    }
    std::cout << "Live Edit selection passed. UIA TextPattern "
              << (text ? "passed" : "unavailable") << std::endl;
}

void foregroundTests() {
    landingTests();
    selectionTests();
    for (int x : {-1920, -128, 0, 2559}) {
        auto normalized = absoluteAxis(x, -1920, 4480);
        require((normalized * 4480 / 65536) - 1920 == x, "virtual screen mapping");
    }
    fails(L"INVALID_REQUEST", []{ absoluteAxis(2560, -1920, 4480); });
    fails(L"INVALID_REQUEST", []{ absoluteAxis(-1921, -1920, 4480); });
    Bounds bounds{-1200, -800, 1200, 600, 144};
    auto pt = logicalPoint(bounds, rect(20, 30, 0, 0));
    require(pt.x == -1170 && pt.y == -755, "mixed DPI");
    fails(L"INVALID_REQUEST", [&]{ logicalPoint(bounds, rect(800, 0, 0, 0)); });
    Frame frame{L"small", bounds, {10, 20, 400, 200}, 100, 50};
    auto pixel = framePoint(frame, rect(0, 49, 0, 0));
    require(pixel.x == -1188 && pixel.y == -582, "scaled crop");
    fails(L"INVALID_REQUEST", [&]{ framePoint(frame, rect(-1, 0, 0, 0)); });

    for (auto key : {L"win+l", L"win+r", L"Ctrl+Alt+Del", L"CTRL+SHIFT+ESC", L"Alt+Tab",
                     L"alt+esc", L"ctrl+esc", L"Alt+F4", L"ctrl+shift+.", L"win", L"ctrl+v"})
        fails(L"UNSUPPORTED_ACTION", [&]{ shortcut(key); });
    require(shortcut(L"Enter").size() == 2 && shortcut(L"Shift+Tab").size() == 4, "safe key batches");
    validateTyping(L"Sample \U0001f34b");
    for (auto text : {L"\r", L"a\nb", L"\t", L"\b", L"\x1b", L"\x7f", L"\u2028"})
        fails(L"UNSUPPORTED_ACTION", [&]{ validateTyping(text); });
    Inspection normal(GetCurrentProcessId(), true);
    for (auto method : {L"foreground_type", L"foreground_click", L"foreground_scroll", L"foreground_app",
                        L"foreground_press", L"foreground_drag", L"_verify"})
        fails(L"UNSUPPORTED_ACTION", [&]{ normal.run({method, Object{}}); });

    for (int held : {VK_LCONTROL, VK_SHIFT, VK_LBUTTON, VK_RBUTTON, int('A')})
        require(anyKeyDown([&](int key) { return key == held ? 0x8000 : 0; }), "held input");
    require(!anyKeyDown([](int){return 1;}), "ignore old key transitions");
    Activity a;
    require((a.tag & ~ULONG_PTR(UINT32_MAX)) == 0 && (a.tag & 1) == 1 && a.own(true, DWORD(a.tag)),
            "32-bit SendInput tag");
    a.armed = true;
    a.radius = 18;
    RAWINPUT raw{};
    raw.header.dwType = RIM_TYPEMOUSE;
    raw.data.mouse.usButtonFlags = RI_MOUSE_LEFT_BUTTON_DOWN;
    a.watching[VK_LBUTTON] = true;
    a.deviceInput(raw);
    require(!a.taken && !a.overlapping[VK_LBUTTON], "ignore device-less synthetic echo");
    raw.header.hDevice = reinterpret_cast<HANDLE>(1);
    a.deviceInput(raw);
    require(a.taken && a.overlapping[VK_LBUTTON], "real mouse during drag");
    a.taken = false;
    a.motion(18, 0);
    require(!a.taken, "jitter");
    a.motion(18, 1);
    require(a.taken, "physical motion");
    a.taken = false;
    MSLLHOOKSTRUCT mouse{};
    mouse.flags = LLMHF_INJECTED;
    mouse.dwExtraInfo = a.tag;
    a.mouse(WM_LBUTTONDOWN, mouse);
    require(!a.taken, "tagged mouse");
    mouse.flags = 0;
    a.mouse(WM_MOUSEWHEEL, mouse);
    require(a.taken, "physical wheel even with tag");
    a.taken = false;
    KBDLLHOOKSTRUCT key{};
    key.flags = LLKHF_INJECTED;
    key.dwExtraInfo = a.tag;
    a.keyboard(key);
    require(!a.taken, "own keyboard");
    key.dwExtraInfo ^= 1;
    a.keyboard(key);
    require(a.taken, "foreign injection");
    a.taken = false;
    key.flags = LLKHF_UP;
    a.keyboard(key);
    require(a.taken, "physical key release");
    a.beat = 100;
    require(a.healthy(349) && !a.healthy(351), "stalled monitor");

    for (auto cause : {"takeover", "stall", "stop", "exit", "physical", "disable"}) {
        InputState state(fakeInput);
        auto events = std::make_shared<Activity>();
        events->armed = true;
        events->beat = GetTickCount64();
        state.begin(0, events);
        injected.clear();
        state.send(0, {mouseInput(MOUSEEVENTF_LEFTDOWN)});
        std::string why(cause);
        if (why == "physical") events->signal(VK_LBUTTON);
        if (why == "takeover") events->signal();
        if (why == "stall") events->beat = 0;
        if (why == "stop" || why == "disable") {
            require(state.cancel(), "release acknowledgement");
            fails(L"ABORTED", [&]{ state.send(0, shortcut(L"Enter")); });
            fails(L"ABORTED", [&]{ state.begin(0, events); });
        }
        state.poll();
        if (why != "exit") require(injected.size() == (why == "physical" ? 1 : 2), "immediate unwind");
        require(state.finish() && state.finish(), "idempotent release");
        require(why == "physical" ? injected.size() == 1 :
                injected.size() == 2 && injected.back().mi.dwFlags == MOUSEEVENTF_LEFTUP, "release ownership");
    }
    InputState state(fakeInput);
    state.begin(0, std::make_shared<Activity>());
    injected.clear();
    accept = 2;
    fails(L"OUTCOME_UNKNOWN", [&]{ state.send(0, shortcut(L"shift+tab")); });
    require(injected.size() == 4 && injected[2].ki.wVk == VK_TAB &&
            injected[3].ki.wVk == VK_LSHIFT && (injected[3].ki.dwFlags & KEYEVENTF_KEYUP),
            "short send releases key and modifier in reverse order");
    // Simulate a worker blocked in UIA while a foreground task and a read
    // wait in the queue. Neither cancellation nor disable needs a worker reply.
    Broker broker(GetCurrentProcessId(), true, true, true);
    broker.running = L"inflight";
    broker.inForeground = true;
    broker.worker = std::make_shared<Worker>(broker.owner, false);
    auto original = broker.worker;
    Object answer;
    auto capture = [&](Object const& o) { answer = o; };
    broker.dispatch(R"({"id":"1","method":"foreground_press","params":{"key":"Enter"}})", capture);
    broker.dispatch(R"({"id":"2","method":"probe"})", capture);
    require(broker.pending.size() == 2 && broker.pending.front().foreground, "queue setup");
    broker.dispatch(R"({"id":"3","method":"cancel_foreground"})", capture);
    require(answer.GetNamedObject(L"result").GetNamedBoolean(L"released") &&
            broker.input.epoch != broker.pending.front().ticket, "invalidated queued inputs");
    auto ticket = broker.input.epoch.load();
    broker.dispatch(R"({"id":"4","method":"set_foreground","params":{"enabled":false}})", capture);
    require(!broker.foregroundEnabled && broker.input.epoch != ticket &&
            broker.worker == original && broker.running == L"inflight" && broker.pending.size() == 2,
            "immediate worker-preserving disable");
    broker.dispatch(R"({"id":"5","method":"foreground_type"})", capture);
    require(answer.GetNamedObject(L"error").GetNamedString(L"code") == L"UNSUPPORTED_ACTION",
            "disabled operations");
    broker.dispatch(R"({"id":"6","method":"abort"})", capture);
    require(broker.worker == original && broker.interrupting &&
            broker.pending.empty(), "foreground abort preserves worker");
    std::cout << "Native foreground tests passed" << std::endl;
}

// The helper test client is a child of the fixture process. Only target that
// parent's disposable window, on a hosted CI desktop, at normal integrity.
int foregroundClient(DWORD parent) {
    if (!GetEnvironmentVariableW(L"GITHUB_ACTIONS", nullptr, 0) ||
        processParents().at(GetCurrentProcessId()) != parent) return 1;
    try {
        checkIntegrity(GetCurrentProcess());
        checkDesktop();
        auto owner = GetCurrentProcessId();
        auto app = identify(parent, owner, processParents(), uuid());
        auto window = FindWindowW(L"InspectionFixture", L"Fixture title");
        require(window && windowPid(window) == parent, "disposable target");
        auto bounds = boundsOf(window);
        History history;
        auto snapshot = TreeReader(Object{}, bounds, parent).read(window, 1, history);
        Object p;
        number(p, L"pid", parent);
        put(p, L"snapshotId", snapshot.GetNamedString(L"snapshotId"));
        for (auto& [ref, saved] : history.snapshots.back().refs)
            if (saved.key.name == L"Read fixture") put(p, L"ref", ref);
        Request r{L"foreground_click", p};
        ForegroundTarget target;
        auto info = target.prepare(window, app, history, r);
        InputState input;
        auto activity = std::make_shared<Activity>();
        input.begin(0, activity);
        InputMonitor monitor(*activity);
        ForegroundRun action{owner, input, 0, *activity, [&](Object const& args){ target.verify(args); }};
        action.pin(parent, info);
        monitor.waitForPause([&]{ action.check(); });
        action.activate(false);
        POINT coveredPoint{250, 120};
        fails(L"WINDOW_OCCLUDED", [&]{ action.guard(&coveredPoint, false); });
        action.run(r, info);
        require(input.sent && input.finish(), "live SendInput");
        return 0;
    } catch (Failure const& e) {
        std::cout << to_string(e.code) << ": " << to_string(e.message) << std::endl;
        return 1;
    } catch (std::exception const& e) {
        std::cout << e.what() << std::endl;
        return 1;
    } catch (hresult_error const& e) {
        std::cout << to_string(e.message()) << std::endl;
        return 1;
    }
}
void liveForegroundTests() {
    if (!GetEnvironmentVariableW(L"GITHUB_ACTIONS", nullptr, 0)) return;
    try { checkIntegrity(GetCurrentProcess()); checkDesktop(); }
    catch (Failure const& e) {
        std::cout << "Live foreground SendInput skipped: " << to_string(e.code) << std::endl;
        return;
    }
    Fixture f(WS_POPUP);
    Worker client(GetCurrentProcessId(), true, false, true);
    DWORD code{};
    bool exited = WaitForSingleObject(client.process.get(), 10000) == WAIT_OBJECT_0 &&
                  GetExitCodeProcess(client.process.get(), &code);
    if (!exited || code != 0) {
        std::string diag;
        if (exited && client.reader.line(diag, 4096))
            std::cerr << "live foreground client: " << diag << std::endl;
        require(false, "live foreground client");
    }
    std::cout << "Live foreground SendInput and occlusion passed" << std::endl;
}
