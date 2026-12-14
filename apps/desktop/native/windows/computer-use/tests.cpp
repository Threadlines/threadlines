#include "inspection.h"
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
        require(e.code == code, "wrong failure code");
        return;
    }
    throw std::runtime_error("expected denial");
}

void policyTests() {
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
    Parents parents{{42, 17}, {17, 9}, {9, 3}};
    require(belongsToOwner(42, 9, parents) && belongsToOwner(9, 9, parents) &&
            !belongsToOwner(17, 42, parents), "owner ancestry");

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
    require(code(R"({"id":"x","method":"snapshot","params":{"ocr":true}})") == L"OCR_UNAVAILABLE", "ocr");
    require(code(R"({"id":"x","method":"screenshot","params":{"windowId":1}})") == L"TARGET_NOT_FOUND", "unknown target");
    std::cout << "Native policy, identity, snapshot, geometry and RPC tests passed" << std::endl;
}

// A real, disposable window and an unrelated covering window on a separate GUI thread.
struct Fixture {
    std::promise<HWND> ready;
    std::thread gui;
    HWND hwnd;
    explicit Fixture(DWORD style) : gui([this, style] {
        WNDCLASSW wc{};
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpfnWndProc = DefWindowProcW;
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
        auto cover = CreateWindowExW(WS_EX_TOPMOST, L"STATIC", L"", WS_POPUP | WS_VISIBLE | SS_BLACKRECT,
            200, 60, 150, 160, nullptr, nullptr, wc.hInstance, nullptr);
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
        DeleteObject(wc.hbrBackground);
    }), hwnd(ready.get_future().get()) {}
    ~Fixture() {
        if (hwnd) PostThreadMessageW(GetWindowThreadProcessId(hwnd, nullptr), WM_QUIT, 0, 0);
        gui.join();
    }
};

void liveTests(DWORD style) {
    Fixture f(style);
    require(f.hwnd != nullptr, "fixture window creation");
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
} // namespace

int main() {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    try {
        policyTests();
        liveTests(WS_POPUP);
        liveTests(WS_OVERLAPPEDWINDOW);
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
