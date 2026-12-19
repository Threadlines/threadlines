#include "inspection.h"
#include "broker.h"
#include <commctrl.h>
#pragma comment(lib, "comctl32.lib")
#include <atomic>
#include <future>
#include <iostream>
#include <thread>

namespace {
using namespace tl;

void require(bool ok, const char* message) {
    if (!ok) throw std::runtime_error(message);
}
template<class F> void fails(const wchar_t* code, F action) {
    try { action(); }
    catch (Failure const& e) {
        if (e.code != code) std::cerr << "Failure expected " << to_string(code) << " got " << to_string(e.code) << std::endl;
        require(e.code == code, "wrong failure code");
        return;
    }
    throw std::runtime_error("expected denial");
}

void policyTests() {
    // Win32 exposes some multiline editors as Document. Cover Edit providers
    // separately, including a field inside a scrollable parent.
    for (bool oversized : {false, true}) {
        Node edit{};
        edit.key.type = UIA_EditControlTypeId;
        edit.key.patterns = Value;
        Ref saved{edit.key};
        saved.original.tooLarge = oversized;
        Text parent = L"viewer";
        Array actions;
        addActions(edit, saved, parent, actions);
        require(actions.Size() == 1 && actions.GetStringAt(0) == L"scroll" &&
                saved.scrollTarget == L"viewer", "non-writable Edit should only scroll");
    }
    for (auto type : {UIA_MenuItemControlTypeId, UIA_SplitButtonControlTypeId}) {
        require(primaryAction(type, Expand | Invoke, ExpandCollapseState_LeafNode) == L"invoke",
                "leaf should invoke");
        require(primaryAction(type, Expand | Invoke, ExpandCollapseState_PartiallyExpanded).empty(),
                "partial expansion should not invoke");
    }
    for (auto exe : {L"CHROME.EXE", L"msedge.exe", L"firefox.exe", L"brave.exe",
                     L"1Password.exe", L"keepassxc.exe", L"consent.exe", L"LogonUI.exe",
                     L"CredentialUIBroker.exe", L"SecurityHealthHost.exe", L"Threadlines.exe"})
        require(protectedApp({exe}), "protected executable");
    require(protectedApp({L"renamed.exe", L"chrome.exe"}), "original filename");
    require(!protectedWindowClass(L"#32770") && protectedWindowClass(L"CredentialDialog") &&
            protectedWindowClass(L"PasswordPrompt") && protectedWindowClass(L"ConsentUX"),
            "ordinary and protected dialogs");
    require(protectedApp({L"custom.exe", L"", L"Microsoft Edge"}), "product");
    require(protectedApp({L"custom.exe", L"", L"", L"Bitwarden Inc."}), "signer");
    require(protectedApp({L"custom.exe", L"", L"", L"", L"Microsoft.SecHealthUI_abc"}), "family");
    require(protectedApp({L"custom.exe", L"", L"", L"", L"", L"Custom!1Password"}), "AUMID");
    Metadata explorer{L"explorer.exe", L"", L"Microsoft\u00ae Windows\u00ae Operating System",
                      L"Microsoft", L"", L"", L"Windows Explorer"};
    for (auto product : {explorer.product, Text(L"Microsoft Windows Operating System"), Text{}}) {
        explorer.product = product;
        require(appLabel(explorer) == L"Windows Explorer", "Windows file description");
    }
    for (auto suite : {L"Microsoft Office",L"Microsoft 365",L"Adobe Acrobat"}) {
        explorer.product = suite;
        explorer.description = L"  Example Editor  ";
        require(appLabel(explorer)==L"Example Editor","suite uses specific description");
    }
    explorer.product = L"  Samsung Magician   ";
    require(appLabel(explorer)==L"Samsung Magician","trim product");
    explorer.product = L"Notes";
    require(appLabel(explorer) == L"Notes", "specific product name");
    explorer.publisher.clear();
    require(appLabel(explorer) == explorer.filename, "unsigned label");
    Parents parents{{42, 17}, {17, 9}, {9, 3}};
    require(belongsToOwner(42, 9, parents) && belongsToOwner(9, 9, parents) &&
            !belongsToOwner(17, 42, parents), "owner ancestry");

    auto images = [](DWORD pid) { return pid==17 ? L"pwsh.exe" : pid==42 ? L"app.exe" : L"electron.exe"; };
    parents[23] = 9;
    parents[24] = 23;
    auto image = [&](DWORD pid) { return Text(images(pid)); };
    require(ownerChain(9,9,parents,image) && ownerChain(23,9,parents,image) &&
            ownerChain(24,9,parents,image) && !ownerChain(42,9,parents,image),"shell app versus Electron descendants");
    auto self = GetCurrentProcessId();
    auto live = processParents();
    require(isOwnerSubprocess(self,9,live) && isOwnerSubprocess(live.at(self),9,live) &&
            protectedApp({L"threadlines-computer-use.exe"}) && protectedApp({L"msedge.exe"}),"helper and broker protected");

    Metadata app{L"notes.exe", L"", L"Notes", L"Microsoft Corporation"};
    require(!protectedApp(app), "normal publisher");
    auto id = appId(app, L"path", L"a", L"");
    require(id.starts_with(L"win:exe:") && id.size() == 72 &&
            id == appId(app, L"path", L"b", L""), "signed id");
    app.publisher.clear();
    auto ephemeral = appId(app, L"path", L"a", L"hash");
    require(ephemeral != appId(app, L"path", L"b", L"hash") &&
            ephemeral != appId(app, L"path", L"a", L"changed"), "unsigned scope");
    app.family = L"Example_xyz";
    app.aumid = L"Example_xyz!Notes";
    require(appId(app, L"", L"", L"") == L"win:package:Example_xyz!Notes", "package id");
    app.aumid = L"Other!Notes";
    fails(L"TARGET_BLOCKED", [&]{ appId(app, L"", L"", L""); });

    Identity first{42, 101, id, L"Notes", L"Microsoft", L"image"};
    Target target{reinterpret_cast<HWND>(123), first, L"notes", {}};
    target.validate(target.hwnd, first, target.cls);
    fails(L"TARGET_NOT_FOUND", [&]{target.validate(nullptr, first, target.cls);});
    for (auto change : {0, 1, 2, 3}) {
        auto now = first;
        if (change == 0) ++now.pid;
        if (change == 1) ++now.started;
        if (change == 2) now.image += L"changed";
        if (change == 3) now.bundleId += L"other";
        fails(L"TARGET_NOT_FOUND", [&]{target.validate(target.hwnd, now, target.cls);});
    }
    require(sensitive(false, false, L"") && sensitive(true, true, L"") &&
            sensitive(true, false, L"PasswordEntry") && !sensitive(true, false, L"subject"), "redaction");
    Object params;
    Limits defaults(params);
    require(defaults.depth == 14 && defaults.nodes == 350, "defaults");
    number(params, L"maxDepth", 999);
    number(params, L"maxNodes", 99999);
    require(Limits(params).depth == 24 && Limits(params).nodes == 800, "caps");
    for (int i = 0; i < 4; ++i) target.history.retain(Snapshot{});
    require(target.history.snapshots.size() == 3, "cache eviction");
    Bounds b{-1200, -100, 1200, 600, 144};
    params.SetNamedValue(L"crop", rect(20, 12, 780, 388));
    auto c = cropFor(b, params);
    require(c.x == 30 && c.y == 18 && c.width == 1170 && c.height == 582, "DPI");
    RECT outer{-1207, -103, 7, 507};
    auto inset = frameCrop(b, outer, 1214, 610, c);
    require(inset.x == 37 && inset.y == 21 && inset.width == c.width && inset.height == c.height,
            "DPI crop with asymmetric frame insets");
    auto visible = frameCrop(b, outer, 1200, 600, c);
    require(visible.x == c.x && visible.y == c.y, "visible frame needs no offset");
    fails(L"WINDOW_NOT_CAPTURABLE", [&]{frameCrop(b, outer, 1214, 611, c);});
    OffsetRect(&outer, 10, 0);
    fails(L"WINDOW_NOT_CAPTURABLE", [&]{frameCrop(b, outer, 1214, 610, c);});
    for (auto r : {rect(-1,0,1,1), rect(0,0,0,1), rect(0,0,801,400)}) {
        params.SetNamedValue(L"crop", r);
        fails(L"INVALID_REQUEST", [&]{cropFor(b, params);});
    }
    Inspection inspector(GetCurrentProcessId());
    Inspection enabled(GetCurrentProcessId(), true);
    auto probe = enabled.run({L"probe", Object{}});
    require(integer(probe, L"protocolVersion") == 4 && !probe.GetNamedBoolean(L"readOnly") &&
            probe.GetNamedBoolean(L"canInteract") == probe.GetNamedBoolean(L"canInspect"), "probe");
    require(inspector.run({L"probe", Object{}}).GetNamedBoolean(L"readOnly"), "read-only default");
    Object mode;
    flag(mode, L"enabled", true);
    fails(L"UNSUPPORTED_ACTION", [&]{ inspector.run({L"set_interaction", mode}); });
    Inspection managed(GetCurrentProcessId(), false, true);
    managed.run({L"set_interaction", mode});
    fails(L"TARGET_NOT_FOUND", [&]{ managed.run({L"click", Object{}}); });
    flag(mode, L"enabled", false);
    managed.run({L"set_interaction", mode});
    fails(L"UNSUPPORTED_ACTION", [&]{ managed.run({L"click", Object{}}); });
    for (auto method : {L"click", L"type", L"scroll", L"press", L"drag", L"app"})
        fails(L"UNSUPPORTED_ACTION", [&]{ inspector.run({method, Object{}}); });
    for (auto method : {L"window_info", L"click", L"type", L"scroll"})
        fails(L"TARGET_NOT_FOUND", [&]{ enabled.run({method, Object{}}); });
    Broker broker(GetCurrentProcessId(), true, true, true);
    for (bool allow : {true, false}) {
        if (!allow) broker.dispatch(R"({"id":"off","method":"set_foreground","params":{"enabled":false}})",
                                    [](Object const& result){ require(result.GetNamedBoolean(L"ok"), "disable foreground"); });
        broker.dispatch(R"({"id":"fill","method":"type","params":{"_foregroundHint":true}})",
                        [](Object const&){ require(false, "type was not queued"); });
        hstring requestId;
        require(!broker.pending.empty() &&
                parse(broker.pending.back().line, requestId).params.GetNamedBoolean(L"_foregroundHint") == allow,
                "typing hint follows the broker setting");
        broker.pending.clear();
    }
    require(step(0, 30) == ScrollAmount_NoAmount && step(120, 20) == ScrollAmount_LargeIncrement &&
            step(-1, 40) == ScrollAmount_SmallDecrement && step(5, 100) == ScrollAmount_NoAmount,
            "bounded scroll increments");
    fails(L"INVALID_REQUEST", []{ step(50001, 0); });
    BString exact;
    exact.data = SysAllocStringLen(Text(valueLimit, L'z').c_str(), static_cast<UINT>(valueLimit));
    auto hash = fieldValue(exact);
    require(!hash.tooLarge && hash.hash.size() == 64, "value at limit");
    exact.data[valueLimit - 1] = L'a';
    require(hash.hash != fieldValue(exact).hash, "digest must include last character");
    auto code = [&](const char* request) {
        auto result = respond(inspector, request);
        require(!result.GetNamedBoolean(L"ok"), "unexpected RPC success");
        return result.GetNamedObject(L"error").GetNamedString(L"code");
    };
    require(code("bad") == L"INVALID_REQUEST", "malformed");
    auto malformed = respond(inspector, R"({"id":"x","method":"apps","params":false})");
    require(!malformed.GetNamedBoolean(L"ok") && malformed.GetNamedString(L"id") == L"x",
            "match malformed request to caller");
    require(code(R"({"id":"x","method":"type"})") == L"UNSUPPORTED_ACTION", "mutation");
    require(code(R"({"id":"x","method":"bogus"})") == L"UNSUPPORTED_ACTION", "unknown");
    require(probe.GetNamedBoolean(L"ocrReady") == bool(tryOcrEngine()), "OCR readiness");
    require(code(R"({"id":"x","method":"snapshot","params":{"ocr":true}})") == L"TARGET_NOT_FOUND", "OCR requires a window");
    require(code(R"({"id":"x","method":"screenshot","params":{"ocr":true}})") == L"UNSUPPORTED_ACTION", "image only");
    require(code(R"({"id":"x","method":"screenshot","params":{"windowId":1}})") == L"TARGET_NOT_FOUND", "unknown target");
    std::cout << "Native policy, identity, snapshot, geometry and RPC tests passed" << std::endl;
}

// A real, disposable window and an unrelated covering window on a separate GUI thread.
std::atomic<UINT> commandSeen{};
LRESULT CALLBACK testMenuProc(HWND w, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_COMMAND && !lp) { commandSeen = LOWORD(wp); return 0; }
    if (msg == WM_INITMENUPOPUP && GetMenuItemCount(reinterpret_cast<HMENU>(wp)) == 0)
        AppendMenuW(reinterpret_cast<HMENU>(wp), MF_STRING, 123, L"R&&D...\tCtrl+R");
    if (msg == WM_APP+16) {
        auto popup = CreateWindowExW(WS_EX_NOACTIVATE, L"InspectionFixture", L"", WS_POPUP | WS_VISIBLE,
            205, 126, 150, 72, w, nullptr, GetModuleHandleW(nullptr), nullptr);
        CreateWindowW(L"EDIT",L"POPUP_SECRET",WS_CHILD | WS_VISIBLE | ES_PASSWORD,
                      8, 8, 118, 44, popup, nullptr, GetModuleHandleW(nullptr), nullptr);
        UpdateWindow(popup);
        return reinterpret_cast<LRESULT>(popup);
    }
    if (msg == WM_APP+15) {
        auto combo = CreateWindowW(L"COMBOBOX", L"", WS_CHILD | WS_VISIBLE | CBS_DROPDOWNLIST,
                                    160, 50, 120, 120, w, nullptr, GetModuleHandleW(nullptr), nullptr);
        SendMessageW(combo, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"First choice"));
        SendMessageW(combo, CB_SHOWDROPDOWN, TRUE, 0);
        return reinterpret_cast<LRESULT>(combo);
    }
    if (msg == WM_APP+14) {
        // A separate top-level window and an owned titled dialog share the UI thread.
        return reinterpret_cast<LRESULT>(CreateWindowExW(WS_EX_NOACTIVATE, L"STATIC",
            wp ? L"Unrelated dialog" : L"", WS_POPUP | WS_VISIBLE | (wp ? WS_CAPTION : 0),
            460, 40, 80, 80, wp ? w : nullptr, nullptr, GetModuleHandleW(nullptr), nullptr));
    }
    if (msg == WM_APP+13) {
        RECT r{};
        GetWindowRect(w, &r);
        auto menu = CreatePopupMenu();
        AppendMenuW(menu, MF_STRING, 125, L"Popup command");
        AppendMenuW(menu, MF_STRING, 126, L"Other command");
        TrackPopupMenuEx(menu, TPM_LEFTALIGN, r.left+(wp ? 205 : 15), r.top+95, w, nullptr);
        DestroyMenu(menu);
        return 0;
    }
    return DefWindowProcW(w,msg,wp,lp);
}

struct Fixture {
    std::promise<HWND> ready;
    std::thread gui;
    HWND hwnd;
    explicit Fixture(DWORD style, bool covered = true, bool ocr = false) : gui([this, style, covered, ocr] {
        WNDCLASSW wc{};
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpfnWndProc = testMenuProc;
        wc.lpszClassName = L"InspectionFixture";
        wc.hbrBackground = CreateSolidBrush(RGB(0, 200, 0));
        RegisterClassW(&wc);
        auto window = CreateWindowExW(0, wc.lpszClassName, L"Fixture title", style | WS_VISIBLE,
            20, 20, 400, 240, nullptr, nullptr, wc.hInstance, nullptr);
        if (!window) { ready.set_value(nullptr); return; }
        CreateWindowExW(0, L"BUTTON", L"Read fixture", WS_CHILD | WS_VISIBLE,
            10, 10, 140, 40, window, nullptr, wc.hInstance, nullptr);
        CreateWindowExW(0, L"EDIT", L"DO_NOT_RETURN", WS_CHILD | WS_VISIBLE | ES_PASSWORD,
            10, 60, 140, 40, window, nullptr, wc.hInstance, nullptr);
        HFONT font{};
        if (ocr) {
            auto label = CreateWindowExW(0, L"STATIC", L"Threadlines OCR 42", WS_CHILD | WS_VISIBLE,
                10, 126, 350, 48, window, nullptr, wc.hInstance, nullptr);
            font = CreateFontW(-32, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, DEFAULT_QUALITY, DEFAULT_PITCH, L"Arial");
            SendMessageW(label, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
        }
        auto cover = CreateWindowExW(WS_EX_TOPMOST, L"STATIC", L"", WS_POPUP | WS_VISIBLE | SS_BLACKRECT,
            200, 60, 150, 160, nullptr, nullptr, wc.hInstance, nullptr);
        if (!covered) {
            ShowWindow(cover, SW_HIDE);
            SetWindowPos(window,HWND_TOPMOST,0,0,0,0,SWP_NOSIZE|SWP_NOMOVE);
            SetForegroundWindow(window);
        }
        UpdateWindow(window);
        UpdateWindow(cover);
        ready.set_value(window);
        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        DestroyWindow(cover);
        DestroyWindow(window);
        UnregisterClassW(wc.lpszClassName, wc.hInstance);
        if (font) DeleteObject(font);
        DeleteObject(wc.hbrBackground);
    }), hwnd(ready.get_future().get()) {}
    ~Fixture() {
        if (hwnd) PostMessageW(hwnd, WM_CANCELMODE, 0, 0);
        if (hwnd) PostThreadMessageW(GetWindowThreadProcessId(hwnd, nullptr), WM_QUIT, 0, 0);
        gui.join();
    }
};

void ocrTests() {
    Bounds lowDpi{-200,100,200,80,96};
    OcrImage up(lowDpi,4096);
    require(up.width==400 && up.height==160 && OcrImage(lowDpi,300).height==120,"low DPI upscale limit");
    auto mapped = up.mapBox({20,16,120,40});
    require(mapped.left==10 && mapped.top==8 && mapped.right==70 && mapped.bottom==28,"2x OCR round trip");
    std::vector<uint8_t> source(200*80*4,255);
    OcrMasks::mask(source,lowDpi,{-190,110,-170,120});
    up.fit(source);
    require(source.size()==400*160*4 && source[0]==255,"upscaled frame");
    for (int y=16; y<44; ++y)
        for (int x=16; x<64; ++x)
            for (int c=0; c<4; ++c) require(!source[(y*400+x)*4+c],"upscaled password mask");
    Snapshot labels;
    labels.bounds = lowDpi;
    Array buttons;
    addOcrWords(labels,buttons,up,L"Aim tuning Layers and keys",{
        {L"tuning",{54,16,60,20}}, {L"Aim",{10,16,36,20}}, {L"Layers",{180,16,66,20}},
        {L"and",{252,16,34,20}}, {L"keys",{292,16,44,20}}});
    require(buttons.Size()==2 && buttons.GetObjectAt(0).GetNamedString(L"text")==L"Aim tuning" &&
            buttons.GetObjectAt(1).GetNamedString(L"text")==L"Layers and keys" &&
            labels.ocrRefs.at(L"t1").right==57 && labels.ocrRefs.at(L"t2").left==90,"separate button targets");
    Bounds b{-1200, -100, 1200, 600, 144};
    auto crop = frameCrop(b, {-1208, -108, 8, 508}, 1216, 616, {0, 0, b.width, b.height});
    require(crop.x == 8 && crop.y == 8, "invisible frame inset");
    OcrImage image(b, 400);
    require(image.width == 400 && image.height == 200, "OCR engine size limit");
    std::vector<uint8_t> pixels(b.width * b.height * 4, 255);
    OcrMasks::mask(pixels, b, {-1210, -101, -1190, -90});
    require(!pixels.front() && !pixels[(11 * b.width + 11) * 4] && pixels[12 * 4], "clipped password mask");
    image.fit(pixels);
    require(pixels.size() == 400 * 200 * 4 && !pixels[3 * 4] && pixels[4 * 4], "mask before resize");
    auto box = image.mapBox({10, 20, 30, 40});
    Snapshot s;
    s.bounds = b;
    Array items;
    for (unsigned i = 0; i < 201; ++i) addOcrLine(s, items, L"Label", box);
    auto first = items.GetAt(0).GetObject();
    auto logical = first.GetNamedObject(L"bounds");
    require(items.Size() == 200 && s.ocrRefs.size() == 200 && s.ocrRefs.contains(L"t200") &&
            first.GetNamedString(L"ref") == L"t1" && !first.HasKey(L"confidence") &&
            integer(logical, L"x") == 20 && integer(logical, L"y") == 40 &&
            integer(logical, L"width") == 60 && integer(logical, L"height") == 80, "logical OCR boxes");
    Fixture f(WS_POPUP, true, true);
    s.bounds = boundsOf(f.hwnd);
    History h;
    h.retain(s);
    Object p;
    put(p, L"ref", L"t1");
    put(p, L"snapshotId", s.id);
    put(p, L"text", L"value");
    Identity app{GetCurrentProcessId(), 1};
    for (auto method : {L"click", L"scroll", L"type"})
        fails(Text(method) == L"type" ? L"UNSUPPORTED_ACTION" : L"NEEDS_FOREGROUND", [&] {
            performAction(f.hwnd, app.pid, h, {method, p}, [] {});
        });
    auto prepare = [&](const wchar_t* method) {
        return ForegroundTarget{}.prepare(f.hwnd, app, h, {method, p}, GetCurrentProcessId());
    };
    for (auto method : {L"foreground_type", L"foreground_press"})
        fails(L"UNSUPPORTED_ACTION", [&]{ prepare(method); });
    for (auto method : {L"foreground_click", L"foreground_scroll"}) {
        auto point = readCoordinates(prepare(method));
        require(point.x == s.bounds.x + 75 && point.y == s.bounds.y + 120 &&
                h.snapshots.empty(), "OCR midpoint and invalidation");
        h.retain(s);
    }
    // A field can move under an OCR line after capture. Verify the live
    // point even when a caller supplies a valid ref and snapshot ID.
    h.snapshots.back().ocrRefs.at(L"t1") = {10, 60, 150, 100};
    ForegroundTarget password;
    auto point = password.prepare(f.hwnd, app, h, {L"foreground_click", p}, GetCurrentProcessId());
    fails(L"TARGET_BLOCKED", [&]{ password.verify(point); });
    h.retain(s);
    ++h.snapshots.back().bounds.dpi;
    fails(L"STALE_SNAPSHOT", [&]{ prepare(L"foreground_click"); });
    h.snapshots.back() = s;
    h.retain(Snapshot{});
    fails(L"STALE_SNAPSHOT", [&]{ prepare(L"foreground_scroll"); });
    std::cout << "OCR geometry, masking, limits and ref tests passed" << std::endl;
    if (!GraphicsCaptureSession::IsSupported()) return;
    auto masked = maskedWindow(f.hwnd, s.bounds);
    for (int y = 60; y < 100; ++y)
        for (int x = 10; x < 150; ++x)
            require(!masked[(y * s.bounds.width + x) * 4 + 1], "live password background not masked");
    std::cout << "Live WGC password masking passed" << std::endl;
    Snapshot live;
    live.bounds = s.bounds;
    if (!tryOcrEngine()) {
        fails(L"OCR_UNAVAILABLE", [&]{ readOcr(f.hwnd, live); });
        std::cout << "Live recognition skipped. No Windows OCR language available" << std::endl;
        return;
    }
    auto lines = readOcr(f.hwnd, live);
    auto output = to_string(lines.Stringify());
    require(output.find("42") != std::string::npos && output.find("DO_NOT_RETURN") == std::string::npos &&
            !live.ocrRefs.empty(), "live covered window OCR");
    std::cout << "Live Windows OCR on covered window passed" << std::endl;
}

void liveTests(DWORD style) {
    Fixture f(style);
    require(f.hwnd != nullptr, "fixture window creation");
    Target target{f.hwnd, {GetCurrentProcessId(), 1, L"win:exe:sample", L"Demo", L"Example",
                          L"privateImage", L"block"}, windowClass(f.hwnd), {}};
    auto pid = GetCurrentProcessId();
    require(listableWindow(f.hwnd,pid),"visible app window");
    for (auto ex : {DWORD(0),DWORD(WS_EX_TOOLWINDOW)}) {
        auto size = ex ? 120 : 16;
        auto ghost = CreateWindowExW(ex,L"STATIC",L"",WS_VISIBLE|WS_POPUP,
            0,0,size,size,nullptr,nullptr,GetModuleHandleW(nullptr),nullptr);
        require(ghost && !listableWindow(ghost,pid),"exclude ghost and tool windows");
        DestroyWindow(ghost);
    }
    auto toolWindow = [&](DWORD extra, DWORD styleBits, const wchar_t* title) {
        auto dialog = CreateWindowExW(WS_EX_TOOLWINDOW | extra, L"STATIC", title,
            WS_VISIBLE | WS_POPUP | styleBits, 0, 0, 300, 160, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
        require(dialog != nullptr, "tool window creation");
        bool listed = listableWindow(dialog, pid);
        require(!launchWindowCandidate(dialog, pid), "never bind a tool window on launch");
        if (listed) {
            UpdateWindow(dialog);
            auto bounds = boundsOf(dialog);
            auto crop = printWindow(dialog, bounds, {10, 20, 22, 15});
            require(crop.size() == 22 * 15 * 4 && crop.back() == 255, "opaque cropped tool dialog");
            if (GraphicsCaptureSession::IsSupported()) {
                auto image = screenshot(dialog, bounds, Object{});
                require(image.GetNamedNumber(L"width") == std::round(bounds.width / bounds.scale()) &&
                        image.GetNamedNumber(L"height") == std::round(bounds.height / bounds.scale()) &&
                        image.GetNamedString(L"base64").size() > 100, "tool dialog screenshot");
            }
            if (SetWindowDisplayAffinity(dialog, WDA_MONITOR))
                fails(L"WINDOW_NOT_CAPTURABLE", [&]{ printWindow(dialog, bounds, {0, 0, 10, 10}); });
        }
        DestroyWindow(dialog);
        return listed;
    };
    require(toolWindow(0, WS_CAPTION, L"Update Available"), "list titled tool dialog");
    require(!toolWindow(WS_EX_NOACTIVATE, WS_CAPTION, L"Update Available"), "exclude non-activating tool");
    require(!toolWindow(0, WS_CAPTION, L""), "exclude untitled tool");
    require(!toolWindow(0, 0, L"Palette"), "exclude captionless tool");
    // Simulate a frame larger than the legacy window's backing bitmap.
    auto previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE);
    require(previous != nullptr, "switch to legacy DPI for fixture");
    auto legacy = CreateWindowExW(WS_EX_TOOLWINDOW, L"STATIC", L"Legacy dialog",
        WS_VISIBLE | WS_POPUP | WS_CAPTION, 0, 0, 300, 160, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    require(SetThreadDpiAwarenessContext(previous) && legacy, "restore DPI after creating legacy dialog");
    RECT physical{};
    require(GetWindowRect(legacy, &physical), "legacy dialog bounds");
    fails(L"WINDOW_NOT_CAPTURABLE", [&]{
        checkPrintScale(legacy, (physical.right - physical.left) * 3 / 2,
                        (physical.bottom - physical.top) * 3 / 2);
    });
    DestroyWindow(legacy);
    EnableWindow(f.hwnd,FALSE);
    History disabled;
    auto tree = TreeReader(Object{},boundsOf(f.hwnd),pid).read(f.hwnd,77,disabled);
    LaunchWindows candidates;
    auto start = LaunchWindows::Clock::now();
    require(windowInfo(target,77).GetNamedBoolean(L"disabled") &&
            Text(tree.GetNamedString(L"tree")).find(L" disabled]")!=Text::npos &&
            !candidates.ready({},{f.hwnd},start) && !candidates.ready({},{f.hwnd},start+1499ms) &&
            candidates.ready({},{f.hwnd},start+1500ms) && candidates.disabled,
            "inspect disabled startup window after longer settle");
    EnableWindow(f.hwnd,TRUE);
    require(!candidates.ready({f.hwnd},{},start+1600ms) &&
            candidates.ready({f.hwnd},{},start+2200ms) && !candidates.disabled,
            "restart stability check when window becomes enabled");
    auto info = windowInfo(target, 77);
    require(info.GetNamedString(L"title") == L"Fixture title" && integer(info, L"windowId") == 77 &&
            !info.HasKey(L"hwnd") && !info.HasKey(L"image"), "single window info");
    auto b = boundsOf(f.hwnd);
    History history;
    auto snapshot = TreeReader(Object{}, b, GetCurrentProcessId()).read(f.hwnd, 42, history);
    auto text = to_string(snapshot.Stringify());
    require(text.find("Read fixture") != std::string::npos &&
            text.find("DO_NOT_RETURN") == std::string::npos, "live password suppression");
    std::cout << "Live UI Automation tests passed" << std::endl;
    if (GraphicsCaptureSession::IsSupported()) {
        RECT outer{};
        require(GetWindowRect(f.hwnd, &outer), "read outer window rectangle");
        auto size = windowItem(f.hwnd).Size();
        std::cout << (style == WS_POPUP ? "WS_POPUP" : "WS_OVERLAPPEDWINDOW")
                  << " WGC " << size.Width << "x" << size.Height
                  << " visible " << b.width << "x" << b.height
                  << " outer " << outer.right - outer.left << "x" << outer.bottom - outer.top << std::endl;
        auto pixels = captureWindow(f.hwnd, b, {230, 100, 10, 10});
        require(pixels.size() == 400 && pixels[1] > 125 && pixels[0] < 50 && pixels[2] < 50,
                "covered area must contain the green target only");
        auto image = screenshot(f.hwnd, b, Object{});
        require(image.GetNamedNumber(L"width") == std::round(b.width / b.scale()) &&
                image.GetNamedNumber(L"height") == std::round(b.height / b.scale()), "visible screenshot size");
        require(image.GetNamedString(L"base64").size() > 100 &&
                image.GetNamedString(L"base64").size() <= 1600000, "encoded screenshot budget");
        std::cout << "WGC captured the covered window and encoded a screenshot" << std::endl;
    } else {
        std::cout << "WGC unavailable on this host" << std::endl;
    }
    if (SetWindowDisplayAffinity(f.hwnd, WDA_MONITOR)) {
        fails(L"WINDOW_NOT_CAPTURABLE", [&]{checkCapture(f.hwnd);});
        SetWindowDisplayAffinity(f.hwnd, WDA_NONE);
    }
    ShowWindow(f.hwnd, SW_MINIMIZE);
    fails(L"WINDOW_NOT_CAPTURABLE", [&]{checkCapture(f.hwnd);});
}
enum Control { Push = 101, Check, Edit, Locked, Password, Disabled, List, Format, Choice, Combo, Viewer, Edit2 };
std::atomic<int> clicks{};
std::atomic<bool> stall{};
LRESULT CALLBACK fixtureProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_COMMAND && LOWORD(wp) == Edit && HIWORD(wp) == EN_CHANGE && stall) {
        writeLine(GetStdHandle(STD_OUTPUT_HANDLE), "writing");
        Sleep(15000);
    }
    if (msg == WM_COMMAND && LOWORD(wp) == Push && HIWORD(wp) == BN_CLICKED) ++clicks;
    if (msg == WM_COMMAND && LOWORD(wp) == Format && HIWORD(wp) == EN_CHANGE) {
        static bool formatting = false;
        if (!formatting) {
            formatting = true;
            SetWindowTextW(reinterpret_cast<HWND>(lp), L"formatted");
            formatting = false;
        }
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

// Run the foreground app in another process. Two windows owned by one
// application share foreground activation privileges on Windows.
int coverProcess() {
    auto title = L"Active cover " + std::to_wstring(GetCurrentProcessId());
    HWND window = CreateWindowExW(WS_EX_TOPMOST, L"STATIC", title.c_str(),
        WS_POPUP | WS_VISIBLE | SS_BLACKRECT, 10, 10, 465, 650, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!window) return 2;
    SetForegroundWindow(window);
    UpdateWindow(window);
    writeLine(GetStdHandle(STD_OUTPUT_HANDLE), "ready");
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) DispatchMessageW(&msg);
    DestroyWindow(window);
    return 0;
}

struct Controls {
    HWND hwnd{}, cover{};
    POINT cursor{};
    std::unique_ptr<Worker> top;
    std::promise<void> ready;
    std::thread gui;
    Controls() : gui([this] {
        WNDCLASSW wc{};
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpfnWndProc = fixtureProc;
        wc.lpszClassName = L"BackgroundControls";
        RegisterClassW(&wc);
        hwnd = CreateWindowExW(0, wc.lpszClassName, L"Background actions", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            20, 20, 420, 640, nullptr, nullptr, wc.hInstance, nullptr);
        auto add = [&](Control id, const wchar_t* cls, const wchar_t* text, DWORD flags, int y, int h = 28) {
            return CreateWindowExW(0, cls, text, WS_CHILD | WS_VISIBLE | flags, 10, y, 300, h,
                hwnd, reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)), wc.hInstance, nullptr);
        };
        add(Push, L"BUTTON", L"Run once", BS_PUSHBUTTON, 5);
        add(Check, L"BUTTON", L"Enable option", BS_AUTOCHECKBOX, 40);
        add(Edit, L"EDIT", L"", ES_AUTOHSCROLL, 75);
        add(Edit2, L"EDIT", L"", ES_AUTOHSCROLL, 570);
        add(Locked, L"EDIT", L"locked", ES_READONLY, 110);
        add(Viewer, L"EDIT", L"one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight",
            ES_READONLY | ES_MULTILINE | WS_VSCROLL, 490, 76);
        add(Password, L"EDIT", L"PRIVATE_PASSWORD", ES_PASSWORD, 145);
        add(Disabled, L"BUTTON", L"Disabled action", WS_DISABLED, 180);
        add(Format, L"EDIT", L"", ES_AUTOHSCROLL, 215);
        auto list = add(List, L"LISTBOX", L"", WS_VSCROLL | LBS_NOTIFY, 250, 85);
        for (int i = 0; i < 18; ++i) {
            auto label = L"Entry " + std::to_wstring(i);
            SendMessageW(list, LB_ADDSTRING, 0, reinterpret_cast<LPARAM>(label.c_str()));
        }
        INITCOMMONCONTROLSEX init{sizeof(init), ICC_TREEVIEW_CLASSES};
        InitCommonControlsEx(&init);
        auto tree = add(Choice, WC_TREEVIEWW, L"", TVS_HASBUTTONS | TVS_LINESATROOT, 350, 100);
        auto insert = [&](HTREEITEM parent, wchar_t* label) {
            TVINSERTSTRUCTW row{};
            row.hParent = parent;
            row.hInsertAfter = TVI_LAST;
            row.item.mask = TVIF_TEXT;
            row.item.pszText = label;
            return reinterpret_cast<HTREEITEM>(SendMessageW(tree, TVM_INSERTITEMW, 0,
                                                           reinterpret_cast<LPARAM>(&row)));
        };
        wchar_t branch[] = L"Branch", leaf[] = L"Leaf";
        insert(insert(TVI_ROOT, branch), leaf);
        auto combo = add(Combo, L"COMBOBOX", L"", CBS_DROPDOWNLIST, 450, 100);
        SendMessageW(combo, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"Option"));
        UpdateWindow(hwnd);
        ready.set_value();
        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        DestroyWindow(hwnd);
        UnregisterClassW(wc.lpszClassName, wc.hInstance);
    }) {
        ready.get_future().get();
        if (!stall) {
            top = std::make_unique<Worker>(GetCurrentProcessId(), false);
            std::string message;
            if (top->reader.line(message, 256) && message == "ready") {
                auto title = L"Active cover " + std::to_wstring(GetProcessId(top->process.get()));
                cover = FindWindowW(L"STATIC", title.c_str());
                if (cover && windowPid(cover) != GetProcessId(top->process.get())) cover = nullptr;
            }
        }
        GetCursorPos(&cursor);
    }
    ~Controls() {
        if (cover) PostThreadMessageW(GetWindowThreadProcessId(cover, nullptr), WM_QUIT, 0, 0);
        top.reset();
        PostThreadMessageW(GetWindowThreadProcessId(hwnd, nullptr), WM_QUIT, 0, 0);
        gui.join();
    }
    HWND child(Control id) const { return GetDlgItem(hwnd, id); }
    void checkActive() {
        POINT current{};
        require(GetForegroundWindow() == cover, "covered app took focus");
        require(GetCursorPos(&current) && current.x == cursor.x && current.y == cursor.y, "cursor moved");
    }
};

void actionTests() {
    Controls f;
    require(f.hwnd && f.cover && f.child(List), "fixture controls");
    require(GetForegroundWindow() == f.cover, "cover was not foreground");
    auto pid = GetCurrentProcessId();
    History history;
    auto snapshot = [&] {
        auto result = TreeReader(Object{}, boundsOf(f.hwnd), pid).read(f.hwnd, 77, history);
        auto text = to_string(result.Stringify());
        require(text.find("PRIVATE_PASSWORD") == std::string::npos, "password value leaked");
        return result;
    };
    auto params = [&](Control control, Text item = {}) {
        auto const& s = history.snapshots.back();
        for (auto const& [ref, saved] : s.refs) {
            if (item.empty() ? saved.key.automationId != std::to_wstring(control) : saved.key.name != item)
                continue;
            Object p;
            put(p, L"snapshotId", s.id);
            put(p, L"ref", ref);
            return p;
        }
        std::cerr << "Missing fixture control " << control << std::endl;
        throw std::runtime_error("missing fixture ref");
    };
    auto run = [&](const wchar_t* method, Object const& p, bool allowForeground = false) {
        return performAction(f.hwnd, pid, history, {method, p}, [&]{ checkWindow(f.hwnd, pid); }, allowForeground);
    };
    auto initial = snapshot();
    auto description = to_string(initial.Stringify());
    for (auto action : {"invoke", "toggle", "setValue", "scroll", "select", "expand"})
        require(description.find(action) != std::string::npos, action);
    for (auto const& [key, saved] : history.snapshots.back().refs)
        require(saved.key.automationId != std::to_wstring(Password), "password got a ref");
    auto click = params(Push);
    for (auto key : {L"point", L"doubleClick", L"modifiers", L"button"}) {
        auto bad = params(Push);
        if (key == Text(L"button")) put(bad, key, L"right");
        else flag(bad, key, true);
        fails(L"UNSUPPORTED_ACTION", [&]{ run(L"click", bad); });
    }
    fails(L"TARGET_DISABLED", [&]{ run(L"click", params(Disabled)); });
    fails(L"STALE_SNAPSHOT", [&]{
        performAction(f.cover, pid, history, {L"click", click}, []{});
    });
    auto unsupportedScroll = params(Push);
    number(unsupportedScroll, L"deltaY", 1);
    auto noCue = [](HWND, std::optional<POINT>) { require(false, "refused action showed a pointer"); };
    publishTarget = noCue;
    fails(L"NEEDS_FOREGROUND", [&]{ run(L"scroll", unsupportedScroll); });
    try {
        run(L"click", params(Edit));
        require(false, "edit click should suggest background typing");
    } catch (Failure const& e) {
        require(e.code == L"UNSUPPORTED_ACTION" && e.message ==
            L"Use computer_type directly on this field in the background without clicking it first.",
            "direct typing guidance for writable edit");
    }
    publishTarget = nullptr;
    fails(L"NEEDS_FOREGROUND", [&]{ run(L"click", params(Locked)); });
    f.checkActive();
    auto changed = history;
    auto& target = changed.snapshots.back().refs.at(Text(click.GetNamedString(L"ref")));
    target.key.runtime.back() ^= 1;
    fails(L"STALE_SNAPSHOT", [&]{
        performAction(f.hwnd, pid, changed, {L"click", click}, []{});
    });
    target = lookup(history, click);
    target.ancestors.front() += L"mismatch";
    fails(L"STALE_SNAPSHOT", [&]{
        performAction(f.hwnd, pid, changed, {L"click", click}, []{});
    });
    EnableWindow(f.hwnd,FALSE);
    fails(L"TARGET_DISABLED", [&]{ run(L"click", click); });
    EnableWindow(f.hwnd,TRUE);
    require(!clicks, "rejected clicks ran");
    std::cout << "Step invoke" << std::endl;
    run(L"click", click);
    for (int i = 0; i < 40 && !clicks; ++i) Sleep(10);
    require(clicks == 1 && history.snapshots.empty(), "button count or invalidation");
    fails(L"STALE_SNAPSHOT", [&]{ run(L"click", click); });
    f.checkActive();

    std::cout << "Step toggle" << std::endl;
    snapshot();
    run(L"click", params(Check));
    require(SendMessageW(f.child(Check), BM_GETCHECK, 0, 0) == BST_CHECKED, "checkbox");
    f.checkActive();

    std::cout << "Step edit" << std::endl;
    snapshot();
    auto locked = params(Locked);
    put(locked, L"text", L"no");
    publishTarget = noCue;
    fails(L"TARGET_READ_ONLY", [&]{ run(L"type", locked); });
    publishTarget = nullptr;
    std::cout << "Step scroll read-only edit" << std::endl;
    auto viewer = params(Viewer);
    auto readOnly = lookup(history, viewer);
    require(!readOnly.writable && !readOnly.scrollTarget.empty(), "read-only edit scroll discovery");
    number(viewer, L"deltaY", 100);
    run(L"scroll", viewer);
    require(SendMessageW(f.child(Viewer), EM_GETFIRSTVISIBLELINE, 0, 0) > 0, "read-only edit scroll");
    f.checkActive();
    std::cout << "Step multi-field background typing" << std::endl;
    snapshot();
    auto older = params(Edit);
    auto olderButton = params(Push);
    auto& prior = history.snapshots.back();
    prior.ocrRefs[L"t1"] = {10, 10, 30, 30};
    // Simulate different ref numbering and a separate popup with the same runtime ID.
    auto alias = lookup(history, older);
    prior.refs.emplace(L"e800", alias);
    alias.popup = f.cover;
    prior.refs.emplace(L"e799", alias);
    snapshot();
    auto fill = params(Edit);
    auto second = params(Edit2);
    auto toggle = params(Check);
    auto remaining = params(Push);
    auto& latest = history.snapshots.back();
    latest.ocrRefs[L"t1"] = {10, 10, 30, 30};
    auto bounds = latest.bounds;
    history.frame = Frame{L"before", bounds, {0, 0, bounds.width, bounds.height},
                          UINT(bounds.width), UINT(bounds.height), latest.popups};
    Object ocr, frame, logical, point;
    coordinates(point, {20, 20});
    put(ocr, L"snapshotId", latest.id);
    put(ocr, L"ref", L"t1");
    put(frame, L"frameId", L"before");
    frame.SetNamedValue(L"point", point);
    put(logical, L"snapshotId", latest.id);
    logical.SetNamedValue(L"point", point);
    put(fill, L"text", L"draft");
    flag(fill, L"submit", true);
    fails(L"UNSUPPORTED_ACTION", [&]{ run(L"type", fill); });
    require(!GetWindowTextLengthW(f.child(Edit)), "submit wrote before refusal");
    flag(fill, L"submit", false);
    run(L"type", fill);
    require(GetWindowTextLengthW(f.child(Edit)) == 5, "empty fill");
    fails(L"STALE_SNAPSHOT", [&]{ run(L"type", fill); });
    fails(L"STALE_SNAPSHOT", [&]{ lookup(history, older); });
    require(!prior.refs.contains(L"e800") && prior.refs.contains(L"e799"), "edit alias or popup scope");
    require(lookup(history, olderButton).activation == L"invoke", "unrelated older ref lost");
    require(!history.frame && history.snapshots.size() == 2 &&
            history.snapshots.front().ocrRefs.empty() && history.snapshots.back().ocrRefs.empty(),
            "typing retained pixel targets");
    for (auto const& targetParams : {ocr, frame, logical}) {
        fails(L"STALE_SNAPSHOT", [&]{
            ForegroundTarget{}.prepare(f.hwnd, Identity{pid, 1}, history,
                                       {L"foreground_click", targetParams}, pid);
        });
    }
    put(second, L"text", L"username");
    run(L"type", second);
    require(GetWindowTextLengthW(f.child(Edit2)) == 8, "second field from the same snapshot");
    run(L"click", toggle);
    require(SendMessageW(f.child(Check), BM_GETCHECK, 0, 0) == BST_UNCHECKED &&
            history.snapshots.empty(), "click after typing did not consume the snapshot");
    fails(L"STALE_SNAPSHOT", [&]{ run(L"click", remaining); });
    f.checkActive();
    snapshot();
    auto overwrite = params(Edit);
    try {
        run(L"click",overwrite);
        require(false,"click on existing draft");
    } catch (Failure const& e) {
        require(e.code==L"UNSUPPORTED_ACTION" && e.message.find(L"only if asked to replace")!=Text::npos,
                "warn before replacing a draft");
    }
    require(GetWindowTextLengthW(f.child(Edit))==5,"click replaced a draft");
    put(overwrite, L"text", L"replacement");
    publishTarget = noCue;
    for (bool allowForeground : {false, true}) {
        try {
            run(L"type", overwrite, allowForeground);
            require(false, "typing replaced a draft without clear");
        } catch (Failure const& e) {
            require(e.code == L"UNSUPPORTED_ACTION" &&
                    e.message.find(L"clear=true only if asked to replace") != Text::npos &&
                    (e.message.find(L"mode=foreground") != Text::npos) == allowForeground,
                    "only suggest foreground insertion when enabled");
        }
    }
    publishTarget = nullptr;
    require(GetWindowTextLengthW(f.child(Edit)) == 5, "refused typing changed the draft");
    flag(overwrite, L"clear", true);
    SetWindowTextW(f.child(Edit), L"other");
    fails(L"STALE_SNAPSHOT", [&]{ run(L"type", overwrite); });
    require(GetWindowTextLengthW(f.child(Edit)) == 5, "changed draft overwritten");
    snapshot();
    overwrite = params(Edit);
    second = params(Edit2);
    flag(overwrite, L"clear", true);
    put(overwrite, L"text", L"replacement");
    run(L"type", overwrite);
    require(GetWindowTextLengthW(f.child(Edit)) == 11, "replace value");
    flag(second, L"clear", true);
    put(second, L"text", L"replacement");
    SetWindowTextW(f.child(Edit2), L"external");
    fails(L"STALE_SNAPSHOT", [&]{ run(L"type", second); });
    require(GetWindowTextLengthW(f.child(Edit2)) == 8, "overwrote externally changed field");

    std::cout << "Step field limits" << std::endl;
    snapshot();
    auto large = params(Edit);
    put(large, L"text", Text(valueLimit + 1, L'a'));
    fails(L"VALUE_TOO_LARGE", [&]{ run(L"type", large); });
    SetWindowTextW(f.child(Edit), Text(valueLimit + 1, L'b').c_str());
    auto big = snapshot();
    require(to_string(big.Stringify()).find("valueTooLarge") != std::string::npos, "over-cap marker");
    large = params(Edit);
    flag(large, L"clear", true);
    put(large, L"text", L"new");
    publishTarget = noCue;
    fails(L"VALUE_TOO_LARGE", [&]{ run(L"type", large); });
    publishTarget = nullptr;
    require(GetWindowTextLengthW(f.child(Edit)) == valueLimit + 1, "large draft changed");
    SetWindowTextW(f.child(Edit), L"");
    snapshot();
    auto secret = params(Edit);
    put(secret, L"text", L"unsafe");
    SendMessageW(f.child(Edit), EM_SETPASSWORDCHAR, L'*', 0);
    fails(L"TARGET_BLOCKED", [&]{ run(L"type", secret); });
    require(!GetWindowTextLengthW(f.child(Edit)), "password write");
    SendMessageW(f.child(Edit), EM_SETPASSWORDCHAR, 0, 0);
    snapshot();
    auto format = params(Format);
    put(format, L"text", L"requested");
    flag(format, L"clear", true);
    fails(L"OUTCOME_UNKNOWN", [&]{ run(L"type", format); });
    require(history.snapshots.empty() && !history.frame, "unconfirmed write retained history");

    std::cout << "Step select" << std::endl;
    snapshot();
    run(L"click", params(List, L"Entry 1"));
    require(SendMessageW(f.child(List), LB_GETCURSEL, 0, 0) == 1, "selection");
    f.checkActive();
    std::cout << "Step scroll" << std::endl;
    snapshot();
    auto scroll = params(List, L"Entry 1");
    number(scroll, L"deltaY", -1);
    require(!run(L"scroll", scroll).GetNamedBoolean(L"dispatched"), "boundary");
    number(scroll, L"deltaY", 100);
    run(L"scroll", scroll);
    require(SendMessageW(f.child(List), LB_GETTOPINDEX, 0, 0) > 0, "scrollable ancestor");
    f.checkActive();
    std::cout << "Step expand" << std::endl;
    snapshot();
    auto tree = f.child(Choice);
    auto root = TreeView_GetRoot(tree);
    run(L"click", params(Choice, L"Branch"));
    require(TreeView_GetNextVisible(tree, root), "tree expand");
    f.checkActive();
    std::cout << "Step leaf" << std::endl;
    snapshot();
    run(L"click", params(Choice, L"Leaf"));
    require(TreeView_GetSelection(tree) == TreeView_GetChild(tree, root), "tree leaf selection");
    f.checkActive();
    std::cout << "Step collapse" << std::endl;
    snapshot();
    run(L"click", params(Choice, L"Branch"));
    require(!TreeView_GetNextVisible(tree, root), "tree collapse");
    f.checkActive();
    for (bool expand : {true, false}) {
        std::cout << "Step combo " << (expand ? "expand" : "collapse") << std::endl;
        snapshot();
        auto request = params(Combo);
        auto const& refs = history.snapshots.back().refs;
        require(std::count_if(refs.begin(), refs.end(), [](auto const& pair) {
            return pair.second.key.type == UIA_ComboBoxControlTypeId &&
                   pair.second.key.automationId == std::to_wstring(Combo);
        }) == 1, "combo popup created a cycle");
        run(L"click", request);
        require((SendMessageW(f.child(Combo), CB_GETDROPPEDSTATE, 0, 0) != 0) == expand, "combo state");
        f.checkActive();
    }
    snapshot();
    auto lost = params(Push);
    int validations = 0;
    fails(L"OUTCOME_UNKNOWN", [&]{
        performAction(f.hwnd, pid, history, {L"click", lost}, [&]{
            if (++validations == 2) stale();
        });
    });
    for (int i = 0; i < 40 && clicks < 2; ++i) Sleep(10);
    require(clicks == 2 && history.snapshots.empty(), "uncertain invoke repeated or retained snapshot");
    f.checkActive();
    std::cout << "Live UIA background action tests passed" << std::endl;
}
// The test executable is its own worker. Hang a real Edit provider in
// EN_CHANGE, after the write has reached the control but before UIA returns.
int blockedWorker() {
    stall = true;
    Controls f;
    History history;
    auto pid = GetCurrentProcessId();
    TreeReader(Object{}, boundsOf(f.hwnd), pid).read(f.hwnd, 77, history);
    auto const& s = history.snapshots.back();
    for (auto const& [ref, saved] : s.refs) {
        if (saved.key.automationId != std::to_wstring(Edit)) continue;
        Object p;
        put(p, L"snapshotId", s.id);
        put(p, L"ref", ref);
        put(p, L"text", L"blocked");
        performAction(f.hwnd, pid, history, {L"type", p}, [&]{ checkWindow(f.hwnd, pid); });
        break;
    }
    return 1;
}

std::vector<HWND> visibleLayers() {
    std::vector<HWND> layers;
    EnumWindows([](HWND h, LPARAM data) -> BOOL {
        DWORD pid{};
        GetWindowThreadProcessId(h,&pid);
        if (pid == GetCurrentProcessId() && IsWindowVisible(h) &&
            (GetWindowLongW(h,GWL_EXSTYLE) & WS_EX_LAYERED))
            reinterpret_cast<std::vector<HWND>*>(data)->push_back(h);
        return TRUE;
    }, reinterpret_cast<LPARAM>(&layers));
    return layers;
}

void menuTests() {
    Fixture f(WS_OVERLAPPEDWINDOW, false);
    auto pid = GetCurrentProcessId();
    History history;
    auto invoke = [&](std::initializer_list<const wchar_t*> parts) {
        Object p;
        Array path;
        for (auto part : parts) path.Append(JsonValue::CreateStringValue(part));
        p.SetNamedValue(L"menuPath", path);
        return menuCommand(f.hwnd, pid, history, p, []{});
    };
    fails(L"NEEDS_FOREGROUND", [&]{ invoke({L"View"}); });
    auto sibling = reinterpret_cast<HWND>(SendMessageW(f.hwnd, WM_APP+14, 0, 0));
    auto dialog = reinterpret_cast<HWND>(SendMessageW(f.hwnd, WM_APP+14, 1, 0));
    require(sibling && dialog && !isOwnedPopup(f.hwnd,pid,sibling) &&
            !isOwnedPopup(f.hwnd,pid,dialog), "unrelated windows on the same GUI thread");
    auto custom = reinterpret_cast<HWND>(SendMessageW(f.hwnd, WM_APP+16, 0, 0));
    DwmFlush();
    Sleep(250);
    require(isOwnedPopup(f.hwnd,pid,custom), "owned frameless popup");
    std::cout << "Verified popup ownership" << std::endl;
    auto frame = boundsOf(f.hwnd);
    auto redacted = TreeReader(Object{}, frame, pid).read(f.hwnd, 42, history);
    require(Text(redacted.Stringify()).find(L"POPUP_SECRET") == Text::npos, "private popup UIA");
    if (GraphicsCaptureSession::IsSupported()) {
        std::cout << "Verified popup accessibility masking" << std::endl;
        auto pixels = captureWithPopups(f.hwnd,frame,{230-frame.x,154-frame.y,16,16});
        require(std::all_of(pixels.begin(), pixels.end(), [](uint8_t c){return !c;}), "popup password pixels");
    }
    std::cout << "Popup password masking passed" << std::endl;
    SendMessageW(custom, WM_CLOSE, 0, 0);
    auto combo = reinterpret_cast<HWND>(SendMessageW(f.hwnd, WM_APP+15, 0, 0));
    COMBOBOXINFO list{sizeof(list)};
    require(combo && GetComboBoxInfo(combo, &list) && list.hwndList, "combo fixture");
    Sleep(180);
    auto dropdowns = activePopups(f.hwnd,pid);
    std::cout << "ComboLBox child=" << !!(GetWindowLongW(list.hwndList,GWL_STYLE)&WS_CHILD)
              << " active=" << dropdowns.size() << std::endl;
    require(dropdowns.size()==1 && dropdowns.front()==list.hwndList, "active combo popup");
    SendMessageW(combo, CB_SHOWDROPDOWN, FALSE, 0);
    SendMessageW(combo, WM_CLOSE, 0, 0);
    auto bar = CreateMenu(), view = CreatePopupMenu(), tools = CreatePopupMenu();
    AppendMenuW(bar, MF_POPUP, reinterpret_cast<UINT_PTR>(view), L"&View");
    AppendMenuW(view, MF_POPUP, reinterpret_cast<UINT_PTR>(tools), L"T&ools\u2026");
    AppendMenuW(view, MF_GRAYED, 124, L"Disabled");
    require(SetMenu(f.hwnd,bar), "attach fixture menu");
    DrawMenuBar(f.hwnd);
    auto front = GetForegroundWindow();
    POINT before{}, after{};
    require(GetCursorPos(&before), "fixture cursor");
    fails(L"TARGET_DISABLED", [&]{ invoke({L"View", L"Disabled"}); });
    fails(L"TARGET_NOT_FOUND", [&]{ invoke({L"View", L"Missing"}); });
    fails(L"TARGET_NOT_FOUND", [&]{ invoke({L"View"}); });
    fails(L"INVALID_REQUEST", [&]{ invoke({L" View"}); });
    MENUINFO style{sizeof(style), MIM_STYLE, MNS_NOTIFYBYPOS};
    require(SetMenuInfo(bar, &style), "position menu");
    fails(L"NEEDS_FOREGROUND", [&]{ invoke({L"view", L"Tools", L"R&D"}); });
    style.dwStyle = 0;
    require(SetMenuInfo(bar, &style), "command menu");
    require(invoke({L"view", L"Tools", L"R&D"}).GetNamedBoolean(L"dispatched"), "menu dispatch");
    for (int n=0; n<100 && !commandSeen; ++n) Sleep(10);
    require(commandSeen == 123 && GetForegroundWindow() == front && GetCursorPos(&after) &&
            before.x == after.x && before.y == after.y, "background menu touched focus or cursor");
    std::cout << "Nested background menu, lazy refresh, disabled items and cursor passed" << std::endl;

    auto b = boundsOf(f.hwnd);
    WindowsOverlay overlay(pid);
    auto ticket = overlay.epoch.load();
    overlay.show(ticket, Cue{f.hwnd,pid});
    overlay.finish(ticket);
    PostMessageW(f.hwnd, WM_APP+13, 1, 0);
    std::vector<HWND> menus;
    for (int n=0; n<150 && menus.empty(); ++n) {
        Sleep(10);
        menus = activePopups(f.hwnd, pid);
    }
    require(menus.size()==1 && windowClass(menus.front())==L"#32768", "active menu owner");
    auto menu = menus.front();
    require(!isOwnedPopup(f.hwnd, pid+1, menu) && !isOwnedPopup(sibling,pid,menu), "foreign popup");
    Sleep(300);
    auto box = boundsOf(menu);
    auto snapshot = TreeReader(Object{},b,pid).read(f.hwnd,42,history);
    Text ref;
    for (auto& [id, item] : history.snapshots.back().refs)
        if (item.popup == menu && item.key.name == L"Popup command") ref = id;
    if (ref.empty()) std::cerr << to_string(snapshot.GetNamedString(L"tree")) << std::endl;
    require(!ref.empty(), "menu UIA ref");
    require(visibleLayers().size()==4, "border lost over menu");
    if (GraphicsCaptureSession::IsSupported()) {
        auto visible = [&](auto grab) {
            try {
                auto pixels = grab();
                auto offset = (size_t(8)*box.width+12)*4;
                return offset+3 < pixels.size() && (pixels[offset]>50 || pixels[offset+2]>50);
            } catch (Failure const&) { return false; }
              catch (hresult_error const&) { return false; }
        };
        auto wgc = visible([&]{ return captureWindow(menu,box,{0,0,box.width,box.height}); });
        auto printed = visible([&]{ return printPopup(f.hwnd,pid,menu,box); });
        std::cout << "Menu pixel probe WGC=" << wgc << " PrintWindow=" << printed << std::endl;
        require(wgc || printed, "no menu capture path");
        auto pixels = captureWithPopups(f.hwnd,b,{0,0,b.width,b.height});
        auto index = (size_t(box.y-b.y+8)*b.width + box.x-b.x+12)*4;
        require(index+3<pixels.size() && (pixels[index]>50 || pixels[index+2]>50), "menu pixels");
        require(screenshot(f.hwnd,b,Object{}).HasKey(L"width"), "encoded menu");
        std::cout << "Composited menu pixels passed" << std::endl;
    }
    Object p;
    put(p, L"snapshotId", history.snapshots.back().id);
    put(p, L"ref", ref);
    ForegroundTarget target;
    auto keys = history;
    auto info = target.prepare(f.hwnd, Identity{pid,1}, history, {L"foreground_click",p},pid);
    auto point = readCoordinates(info);
    InputState input;
    Activity activity;
    ForegroundRun run{pid,input,0,activity,[](Object const&){}};
    run.hwnd=f.hwnd;
    run.pid=pid;
    run.bounds=b;
    run.popup=menu;
    run.popupBounds=box;
    require(run.recipient(&point,false)==menu, "menu click recipient");
    target.verify(info);
    ForegroundTarget key;
    put(p,L"key",L"ArrowDown");
    auto keyInfo = key.prepare(f.hwnd, Identity{pid,1}, keys, {L"foreground_press",p},pid);
    require(option(keyInfo,L"menuKey"), "recognize menu navigation");
    run.menuKey = true;
    auto focus = run.recipient(nullptr,true);
    put(keyInfo,L"focus",std::to_wstring(reinterpret_cast<UINT_PTR>(focus)));
    key.verify(keyInfo);
    PostMessageW(f.hwnd, WM_CANCELMODE, 0, 0);
    for (int i=0; i<100 && IsWindowVisible(menu); ++i) Sleep(10);
    fails(L"STALE_SNAPSHOT", [&]{ target.verify(info); });
    std::cout << "Live menu snapshot, foreground recipient, stale popup and steady border passed" << std::endl;
}

void pointerTests() {
    Cue background{nullptr,1,POINT{10,20},true};
    auto first = OverlayFrame{}.next(background,1,100);
    require(!first.travel && first.position(100).x==10, "first pointer appears at target");
    background.point = POINT{210,20};
    auto next = first.next(background,1,400);
    auto middle = next.position(490);
    require(next.travel==180 && next.position(400).x==10 && middle.x>10 && middle.x<210 &&
            next.position(580).x==210 && next.ping(490)==1 && next.ping(580)==0 &&
            next.ping(1200)==1, "glide before ping");
    require(next.next(background,1,490).origin.x==middle.x &&
            !first.next(background,2,400).travel,"interrupt glide and reset on hide");
    next.finishTime = 450;
    require(next.alpha(1200)>0 && next.alpha(1200)<1 && next.alpha(1350)==0,"fade after finish");
    auto distant = background;
    distant.point = POINT{-1900,40};
    require(next.next(distant,1,500).travel==420,"long glide capped");
    auto foreground = background;
    foreground.foreground = true;
    auto click = next.next(foreground,1,600);
    require(!click.travel && !click.next(background,1,700).travel,"never glide the system cursor");
    for (bool light : {false,true}) {
        PointerBitmap bitmap(96,light);
        auto arrow = first.paint(&bitmap,light,96,800);
        auto fill = light ? 0xff2b55dfu : 0xff5b8cffu;
        require(arrow.pixel(5,5)==fill && arrow.pixel(30,-30)==0 && (arrow.pixel(13,13)>>24)<64 &&
                (arrow.pixel(5,20)&0xffffff)==0 && (arrow.pixel(5,20)>>24)>0,"stemless arrow and shadow");
        auto rim = arrow.pixel(5,16);
        require(light ? rim==0xffffffffu : (rim>>24)>240 && (rim&255)<30,"theme rim");
        auto pulse = click.paint(&bitmap,light,96,600);
        require(!pulse.arrow && (pulse.pixel(0,0)>>24)==82 && pulse.pixel(5,13)==0 &&
                click.paint(&bitmap,light,96,1220).pixel(5,5)==0,"foreground pulse without arrow");
        for (int y=-36; y<36; ++y) for (int x=-36; x<36; ++x) {
            auto p = next.paint(&bitmap,light,96,1200).pixel(x,y);
            auto a = p >> 24;
            require((p&255)<=a && ((p>>8)&255)<=a && ((p>>16)&255)<=a, "premultiplied pointer");
        }
    }
    foreground.drag = true;
    foreground.click = false;
    auto drag = click.next(foreground,1,800);
    auto held = drag.paint(nullptr,false,96,850);
    require(held.pixel(0,0)>>24 < held.pixel(9,0)>>24 && held.pixel(12,0)==0,"held ring");
    std::cout << "Pointer geometry, themes, foreground pulse, glide and fade passed" << std::endl;
}

void overlayTests() {
    pointerTests();
    Fixture f(WS_POPUP,false);
    auto b = boundsOf(f.hwnd);
    POINT point{b.x+230,b.y+100};
    auto pid = GetCurrentProcessId();
    auto waitLayers = [&](size_t n) {
        for (int i=0; i<200 && visibleLayers().size()!=n; ++i) Sleep(10);
        if (visibleLayers().size()!=n) {
            std::cerr << "Overlay layers=" << visibleLayers().size()
                      << " front=" << (GetForegroundWindow()==f.hwnd)
                      << " hit=" << (WindowFromPoint(point)==f.hwnd) << std::endl;
            OverlayLayer probe;
            bool drawn = probe.draw(point.x,point.y,16,16,[](int,int){return 0xffffffffu;});
            auto error = GetLastError();
            std::cerr << "Overlay probe drawn=" << drawn << " error=" << error << std::endl;
        }
        require(visibleLayers().size()==n, n ? "missing overlay" : "overlay still visible");
    };
    std::vector<HWND> windows;
    {
        Broker broker(pid,true);
        broker.running = L"busy";
        broker.pending.push_back({L"queued","",false});
        Cue cue{f.hwnd,pid,point,true};
        auto ticket = broker.overlay.epoch.load();
        broker.overlay.show(ticket,cue);
        waitLayers(5);
        for (auto window : visibleLayers()) {
            DWORD affinity{};
            require((GetWindowLongW(window,GWL_EXSTYLE)&overlayStyles)==overlayStyles, "layer styles");
            require(GetWindowDisplayAffinity(window,&affinity) && affinity==WDA_EXCLUDEFROMCAPTURE,
                    "overlay capture exclusion");
        }
        require(WindowFromPoint(point)==f.hwnd, "pointer intercepted input");
        require(WindowFromPoint({b.x+1,b.y+100})==f.hwnd, "border intercepted input");
        if (GraphicsCaptureSession::IsSupported()) {
            auto pixels = captureWindow(f.hwnd,b,{220,90,40,40});
            require(pixels.size()==6400, "overlay sample");
            for (size_t i=0;i<pixels.size();i+=4)
                require(pixels[i]<50 && pixels[i+1]>125 && pixels[i+2]<50, "overlay pixel in WGC");
        }
        broker.overlay.finish(ticket);
        waitLayers(4);
        broker.overlay.finish(ticket); // The next request failed before dispatch.
        Sleep(50);
        require(visibleLayers().size()==4, "border lost or expired cue revived");
        auto borders = visibleLayers();
        cue.point = POINT{point.x+100,point.y};
        broker.overlay.show(ticket,cue);
        waitLayers(5);
        Sleep(220);
        for (auto edge : borders) require(IsWindowVisible(edge),"glide hid a border");
        require(WindowFromPoint(*cue.point)==f.hwnd,"gliding pointer intercepted input");
        bool answered = false;
        broker.dispatch(R"({"id":"hide","method":"overlay_hide"})",[&](Object const& response){
            answered = response.GetNamedBoolean(L"ok");
        });
        require(answered && broker.pending.size()==1 && broker.running==L"busy", "hide queued behind worker");
        broker.overlay.show(ticket,cue);
        waitLayers(0);
        broker.overlay.show(broker.overlay.epoch.load(),cue);
        waitLayers(5);
        broker.cancel(cancelled,[](Object const&){});
        waitLayers(0);
        broker.overlay.show(broker.overlay.epoch.load(),cue);
        waitLayers(5);
        windows = visibleLayers();
    }
    for (auto window : windows) require(!IsWindow(window), "overlay leaked after shutdown");
    std::cout << "Live overlay, hit testing, capture exclusion, cancellation and teardown passed" << std::endl;
}

void cancellationTests() {
    Broker broker(GetCurrentProcessId(), true);
    auto worker = std::make_shared<Worker>(broker.owner, true);
    broker.worker = worker;
    broker.running = L"sent";
    broker.writing = true;
    broker.pending.push_back({L"queued", "", true});
    std::string message;
    require(worker->reader.line(message, 256) && message == "writing", "worker never started writing");
    std::vector<Object> replies;
    broker.cancel({L"ABORTED", L"Stopped"}, [&](Object const& r){ replies.push_back(r); });
    require(WaitForSingleObject(worker->process.get(), 3000) == WAIT_OBJECT_0, "worker still running");
    require(replies.size() == 2 && !broker.worker && broker.pending.empty(), "cancelled pending work");
    require(replies.front().GetNamedBoolean(L"workerReset"), "cancel must invalidate worker refs");
    auto sent = replies.front().GetNamedObject(L"error");
    auto queued = replies.back().GetNamedObject(L"error");
    require(sent.GetNamedString(L"code") == L"OUTCOME_UNKNOWN" &&
            sent.GetNamedBoolean(L"inspectBeforeRetry") && !sent.GetNamedBoolean(L"retryable") &&
            queued.GetNamedString(L"code") == L"ABORTED", "cancel after dispatch");
    for (auto reason : {L"TIMEOUT", L"HELPER_DISCONNECTED"}) {
        broker.running = L"sent";
        broker.cancel({reason, L""}, [](Object const& r) {
            require(r.GetNamedObject(L"error").GetNamedBoolean(L"inspectBeforeRetry"), "interruption");
        });
    }
    std::cout << "Native cancellation during a live edit passed" << std::endl;
}
#include "foregroundTests.h"
#include "launchTests.h"
} // namespace

int wmain(int argc, wchar_t** argv) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    try {
        if (argc == 4 && Text(argv[1]) == L"--worker" && Text(argv[3]) == L"--launch")
            return launchTestWorker(wcstoul(argv[2], nullptr, 10));
        if (argc == 3 && Text(argv[1]) == L"--worker") return coverProcess();
        if (argc == 4 && Text(argv[1]) == L"--worker" && Text(argv[3]) == L"--foreground")
            return foregroundClient(wcstoul(argv[2], nullptr, 10));
        if (argc == 4 && Text(argv[1]) == L"--worker" && Text(argv[3]) == L"--foreground-off") {
            std::string line;
            Reader{GetStdHandle(STD_INPUT_HANDLE)}.line(line, 64);
            return 0;
        }
        if (argc == 4 && Text(argv[1]) == L"--worker" && Text(argv[3]) == L"--managed")
            return embeddedFixture(wcstoul(argv[2], nullptr, 10));
        if (argc == 4 && Text(argv[1]) == L"--worker") return blockedWorker();
        policyTests();
        launchPolicyTests();
        launchDiscoveryTest();
        launchCancelTest();
        liveLaunchTest();
        installedWebViewTest();
        childWindowTest();
        ocrTests();
        foregroundTests();
        liveForegroundTests();
        liveTests(WS_POPUP);
        liveTests(WS_OVERLAPPEDWINDOW);
        actionTests();
        overlayTests();
        menuTests();
        cancellationTests();
        return 0;
    } catch (tl::Failure const& e) {
        std::cerr << winrt::to_string(e.code) << std::endl;
    } catch (winrt::hresult_error const& e) {
        std::cerr << winrt::to_string(e.message()) << std::endl;
    } catch (std::exception const& e) {
        std::cerr << e.what() << std::endl;
    }
    return 1;
}
