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
    try { verifySelection(full,false,false); }
    catch (Failure const& e) { require(Text(e.message).find(L"clear=true")!=Text::npos,"selection guidance"); }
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

void embeddedPolicyTests() {
    const Text exe = L"msedgewebview2.exe", publisher = L"Microsoft Corporation";
    require(webViewIdentity(exe, publisher, {exe, L"MSEDGEWEBVIEW2.EXE"}), "WebView2 identity");
    require(!webViewIdentity(exe, publisher, {L"msedge.exe"}) &&
            !webViewIdentity(exe, publisher, {exe, L"msedge.exe"}) &&
            !webViewIdentity(exe, publisher, {exe, L""}) &&
            !webViewIdentity(exe, publisher, {}) &&
            !webViewIdentity(L"other.exe", publisher, {exe}) &&
            !webViewIdentity(exe, L"", {exe}) &&
            !webViewIdentity(exe, publisher + L" Test", {exe}), "reject renamed or unsigned runtimes");
    require(protectedApp({exe}), "no standalone WebView2 approval");
    requireNormalIntegrity(SECURITY_MANDATORY_LOW_RID, 0);
    fails(L"TARGET_ELEVATED", []{ requireNormalIntegrity(SECURITY_MANDATORY_HIGH_RID, 0); });
    fails(L"TARGET_ELEVATED", []{ requireNormalIntegrity(SECURITY_MANDATORY_MEDIUM_RID, 1); });
    Parents parents{{1,0}, {2,1}, {3,2}, {4,5}, {5,0}, {6,7}, {7,6}};
    auto shell = parents;
    shell[1] = 7;
    shell[7] = 9;
    auto images = [](DWORD p) { return Text(p==9 ? L"electron.exe" : p==7 ? L"pwsh.exe" :
                                            p==1 ? L"app.exe" : L"msedgewebview2.exe"); };
    require(webViewChain(3,1,9,shell,images)==std::vector<DWORD>{2,3},"WebView2 under shell app");
    auto chain = webViewChain(3, 1, 9, parents);
    require(chain == std::vector<DWORD>{2,3} && webViewChain(2,1,9,parents) == std::vector<DWORD>{2},
            "browser and renderer ancestry");
    for (DWORD pid : {4,6,8}) fails(L"TARGET_BLOCKED", [&]{ webViewChain(pid,1,9,parents); });
    fails(L"TARGET_BLOCKED", [&]{ webViewChain(3,1,2,parents); });
    for (DWORD i = 10; i <= 18; ++i) parents[i] = i == 10 ? 1 : i-1;
    fails(L"TARGET_BLOCKED", [&]{ webViewChain(18,1,9,parents); });
    checkWebViewChain(chain, 1, [](DWORD pid){ return pid; });
    fails(L"TARGET_BLOCKED", [&]{ checkWebViewChain(chain, 4, [](DWORD pid){ return pid; }); });
    fails(L"TARGET_BLOCKED", [&]{ checkWebViewChain(chain, 1, [](DWORD pid){ return 5-pid; }); });
    fails(L"TARGET_BLOCKED", [&]{
        checkWebViewChain(chain, 1, [&](DWORD pid) {
            if (!webViewIdentity(pid == 2 ? L"other.exe" : exe, publisher, {exe})) blocked();
            return pid;
        });
    });

    Node node;
    node.valid = node.enabled = true;
    HitPath deep;
    for (int i = 0; i <= 96; ++i) {
        node.key.runtime = {42, i};
        deep.visit(node);
    }
    deep.complete();
    node.key.runtime = {42, 97};
    fails(L"TARGET_BLOCKED", [&]{ deep.visit(node); });
    HitPath cycle;
    cycle.visit(node);
    fails(L"TARGET_BLOCKED", [&]{ cycle.visit(node); });
    node.enabled = false;
    HitPath disabled;
    disabled.visit(node);
    fails(L"TARGET_DISABLED", [&]{ disabled.complete(); });
    node.hidden = true;
    fails(L"TARGET_BLOCKED", [&]{ HitPath{}.visit(node); });
    std::cout << "WebView2 ancestry, signer, integrity and deep hit path tests passed" << std::endl;
}

void inputPauseTests() {
    constexpr ULONGLONG wrap = 1ULL << 32;
    require(InputHistory{}.lastHuman(wrap+25,UINT32_MAX-9)==wrap-10,"idle timestamp across wrap");
    require(InputHistory{}.lastHuman(wrap+25,26)==wrap+25,"future tick cannot look idle");
    auto pause = [](bool physical, bool synthetic) {
        Activity state;
        auto start = GetTickCount64();
        InputHistory history{synthetic ? start : 0,0};
        auto tick = DWORD(physical || synthetic ? start : start-2000);
        state.last = history.lastHuman(start,tick);
        InputMonitor::wait(state,[&]{ state.beat = GetTickCount64(); },
            [&]{ return history.lastHuman(GetTickCount64(),tick); },[]{ return false; });
        auto elapsed = GetTickCount64()-start;
        require(state.armed && (physical ? elapsed>=1500 : elapsed<200),"wait only for recent physical input");
        state.keyboard(KBDLLHOOKSTRUCT{});
        require(state.taken,"takeover immediately after arming");
    };
    pause(false,false);
    pause(false,true);
    pause(true,false);
    auto now = GetTickCount64();
    require(InputHistory{now-50,now-80}.lastHuman(now,DWORD(now-50))==now-80 &&
            InputHistory{now-50,0}.lastHuman(now,DWORD(now-49))==now-49,"preserve real input near injection");
    std::cout << "Idle, synthetic, physical pause and takeover passed" << std::endl;
}

void foregroundTests() {
    inputPauseTests();
    embeddedPolicyTests();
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

bool liveForegroundOptIn() {
    wchar_t value[3]{};
    return GetEnvironmentVariableW(L"GITHUB_ACTIONS",nullptr,0) ||
           (GetEnvironmentVariableW(L"THREADLINES_LIVE_FOREGROUND",value,3)==1 && value[0]==L'1');
}

// Keep the disposable fixture distinct from the broker parent, which is protected.
int foregroundClient(DWORD parent) {
    if (!liveForegroundOptIn()) return 1;
    try {
        auto parents = processParents();
        auto self = GetCurrentProcessId(), caller = parents.at(self);
        if (canonicalImage(parent)!=canonicalImage(self) || canonicalImage(caller)!=canonicalImage(self)) return 1;
        if (caller==parent) {
            Worker client(parent,true,false,true);
            DWORD code{};
            if (WaitForSingleObject(client.process.get(),15000)!=WAIT_OBJECT_0 ||
                !GetExitCodeProcess(client.process.get(),&code)) return 1;
            std::string diag;
            if (code && client.reader.line(diag,4096)) std::cout << diag << std::endl;
            return int(code);
        }
        if (parents.at(caller)!=parent) return 1;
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
        auto info = target.prepare(window, app, history, r, owner);
        InputState input;
        auto activity = std::make_shared<Activity>();
        input.begin(0, activity);
        InputMonitor monitor(*activity,input.history);
        ForegroundRun action{owner, input, 0, *activity, [&](Object const& args){ target.verify(args); }};
        action.pin(parent, info);
        monitor.waitForPause([&]{ action.check(); });
        action.activate(false);
        POINT coveredPoint{250, 120};
        fails(L"WINDOW_OCCLUDED", [&]{ action.guard(&coveredPoint, false); });
        action.run(r, info);
        require(input.sent && input.finish(), "live SendInput");

        PostMessageW(window, WM_APP+13, 0, 0);
        for (int i=0; i<100 && activePopups(window,parent).empty(); ++i) Sleep(10);
        Sleep(200);
        TreeReader(Object{}, bounds, parent).read(window, 1, history);
        Object menu;
        put(menu, L"snapshotId", history.snapshots.back().id);
        for (auto& [ref, saved] : history.snapshots.back().refs)
            if (saved.popup && saved.key.name == L"Popup command") put(menu, L"ref", ref);
        require(menu.HasKey(L"ref"), "menu target");
        Request click{L"foreground_click",menu};
        ForegroundTarget item;
        auto popup = item.prepare(window, app, history, click, owner);
        input.begin(0, activity);
        ForegroundRun choose{owner,input,0,*activity,[&](Object const& args){ item.verify(args); }};
        choose.pin(parent,popup);
        monitor.waitForPause([&]{ choose.check(); });
        choose.run(click,popup);
        require(input.sent && input.finish(), "live menu click");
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
    if (!liveForegroundOptIn()) {
        std::cout << "Live foreground SendInput skipped. Set THREADLINES_LIVE_FOREGROUND=1 to opt in." << std::endl;
        return;
    }
    try { checkIntegrity(GetCurrentProcess()); checkDesktop(); }
    catch (Failure const& e) {
        std::cout << "Live foreground SendInput skipped: " << to_string(e.code) << std::endl;
        return;
    }
    Fixture f(WS_POPUP);
    Worker client(GetCurrentProcessId(), true, false, true);
    DWORD code{};
    bool exited = WaitForSingleObject(client.process.get(), 20000) == WAIT_OBJECT_0 &&
                  GetExitCodeProcess(client.process.get(), &code);
    if (!exited || code != 0) {
        std::string diag;
        if (exited && client.reader.line(diag, 4096))
            std::cerr << "live foreground client: " << diag << std::endl;
        require(false, "live foreground client");
    }
    for (int i=0; i<100 && commandSeen != 125; ++i) Sleep(10);
    require(commandSeen == 125, "foreground menu command");
    commandSeen = 0;
    std::cout << "Live foreground SendInput, menu click and occlusion passed" << std::endl;
}

// A second process puts a real child HWND in the disposable host. No input is sent.
LRESULT CALLBACK embeddedProc(HWND window, UINT message, WPARAM w, LPARAM l, UINT_PTR, DWORD_PTR) {
    if (message == WM_CANCELMODE) SetPropW(window, L"ReceivedCancel", reinterpret_cast<HANDLE>(1));
    if (message == WM_APP) {
        auto popup = CreateWindowExW(WS_EX_NOACTIVATE, L"STATIC", L"Capture fixture", WS_POPUP,
            0, 0, 1, 1, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
        if (!popup) return FALSE;
        SetCapture(popup);
        return GetCapture() == popup;
    }
    return DefSubclassProc(window, message, w, l);
}

int embeddedFixture(DWORD parent) {
    auto host = FindWindowW(L"InspectionFixture", L"Fixture title");
    if (!host || windowPid(host) != parent || processParents().at(GetCurrentProcessId()) != parent) return 1;
    auto child = CreateWindowExW(0, L"EDIT", L"Embedded fixture", WS_POPUP,
                                 0, 0, 130, 42, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!child || !SetWindowSubclass(child, embeddedProc, 1, 0)) return 2;
    SetWindowLongPtrW(child, GWL_STYLE, WS_CHILD);
    SetParent(child, host);
    if (GetAncestor(child, GA_ROOT) != host) return 3;
    SetWindowPos(child, HWND_TOP, 160, 100, 130, 42, SWP_SHOWWINDOW | SWP_NOACTIVATE);
    SetFocus(child);
    if (GetFocus() != child) return 4;
    writeLine(GetStdHandle(STD_OUTPUT_HANDLE), "ready");
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return 0;
}

void childWindowTest() {
    Fixture host(WS_POPUP, false);
    auto pid = GetCurrentProcessId();
    Worker child(pid, false, true);
    std::string message;
    require(child.reader.line(message, 64) && message == "ready", "cross-process SetParent fixture");
    auto bounds = boundsOf(host.hwnd);
    auto pane = WindowFromPoint({bounds.x + 170, bounds.y + 110});
    auto childPid = GetProcessId(child.process.get());
    require(pane && windowPid(pane) == childPid && GetAncestor(pane, GA_ROOT) == host.hwnd, "child hit");
    GUITHREADINFO gui{sizeof(GUITHREADINFO)};
    require(GetGUIThreadInfo(0, &gui) && GetForegroundWindow() == host.hwnd &&
            gui.hwndActive == host.hwnd && gui.hwndFocus == pane, "cross-process focus");
    // Model the desktop as a sibling, so the owner exclusion cannot mask a failed image check.
    Worker desktop(pid, false, false, true);
    auto owner = GetProcessId(desktop.process.get());
    require(webViewChain(childPid, pid, owner, processParents()) == std::vector<DWORD>{childPid},
            "independent desktop owner");
    wchar_t image[32768]{};
    DWORD n = static_cast<DWORD>(std::size(image));
    require(QueryFullProcessImageNameW(child.process.get(), 0, image, &n), "read child path");
    fails(L"TARGET_BLOCKED", [&]{ verifyWebViewImage(image); });
    InputState input(fakeInput);
    Activity activity;
    ForegroundRun run{owner, input, 0, activity, [](Object const&){}};
    run.hwnd = host.hwnd;
    run.pid = pid;
    run.embedded.emplace(owner, pid, 1);
    require(run.inside(host.hwnd, false) && !run.inside(pane, false) && !run.inside(pane, true),
            "unverified embedded process");
    History history;
    history.frame = Frame{L"frame", bounds, {0, 0, bounds.width, bounds.height},
                          UINT(bounds.width), UINT(bounds.height)};
    Object params, point;
    put(params, L"frameId", L"frame");
    coordinates(point, {170, 110});
    params.SetNamedValue(L"point", point);
    ForegroundTarget target;
    auto info = target.prepare(host.hwnd, Identity{pid, 1}, history, {L"foreground_click", params}, owner);
    fails(L"TARGET_BLOCKED", [&]{ target.verify(info); });
    std::cout << "Cross-process SetParent: active host, child focus, unverified child blocked" << std::endl;
    // Simulate an out-of-root drag loop. Never send real mouse input from this fixture.
    require(SendMessageW(pane, WM_APP, 0, 0) && GetGUIThreadInfo(0, &gui) &&
            gui.hwndCapture && GetAncestor(gui.hwndCapture, GA_ROOT) != host.hwnd &&
            !run.inside(gui.hwndCapture, true), "separate capture window blocked");
    input.begin(0, std::make_shared<Activity>());
    input.setDragSource(host.hwnd, childPid, pane);
    injected.clear();
    input.send(0, {mouseInput(MOUSEEVENTF_LEFTDOWN)});
    require(input.cancel() && GetPropW(pane, L"ReceivedCancel") && injected.size() == 2 &&
            injected.back().mi.dwFlags == MOUSEEVENTF_LEFTUP, "cancel the original child on capture transfer");
    std::cout << "Cross-process drag cancellation reached the original child" << std::endl;
}

void installedWebViewTest() {
    bool edge = false, webView = false;
    for (auto base : {L"C:\\Program Files (x86)\\Microsoft\\", L"C:\\Program Files\\Microsoft\\"}) {
        auto edgePath = Text(base) + L"Edge\\Application\\msedge.exe";
        if (GetFileAttributesW(edgePath.c_str()) != INVALID_FILE_ATTRIBUTES) {
            fails(L"TARGET_BLOCKED", [&]{ verifyWebViewImage(edgePath); });
            edge = true;
        }
        auto runtime = Text(base) + L"EdgeWebView\\Application\\";
        WIN32_FIND_DATAW entry{};
        auto search = FindFirstFileW((runtime + L"*").c_str(), &entry);
        if (search == INVALID_HANDLE_VALUE) continue;
        do {
            if (entry.cFileName[0] == L'.') continue;
            auto path = runtime + entry.cFileName + L"\\msedgewebview2.exe";
            if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) continue;
            handle file{CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr)};
            std::cout << "WebView2 signer: " << to_string(verifiedPublisher(path, file.get())) << std::endl;
            visitVersions(path, [](auto read) {
                std::cout << "WebView2 original: " << to_string(read(L"OriginalFilename")) << std::endl;
            });
            verifyWebViewImage(path);
            webView = true;
        } while (FindNextFileW(search, &entry));
        FindClose(search);
    }
    if ((!webView || !edge) && !GetEnvironmentVariableW(L"GITHUB_ACTIONS", nullptr, 0)) {
        std::cout << "Installed runtime check incomplete. WebView2=" << webView << " Edge=" << edge << std::endl;
        return;
    }
    require(webView && edge, "Windows CI requires both WebView2 and Edge");
    std::cout << "Installed WebView2 accepted and Edge rejected" << std::endl;
}
