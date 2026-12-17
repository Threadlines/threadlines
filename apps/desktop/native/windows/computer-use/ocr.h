#pragma once
#include "capture.h"
#include "snapshot.h"
#include <winrt/Windows.Globalization.h>
#include <winrt/Windows.Media.Ocr.h>

namespace tl {
using winrt::Windows::Media::Ocr::OcrEngine;

inline OcrEngine tryOcrEngine() {
    try { return OcrEngine::TryCreateFromUserProfileLanguages(); }
    catch (hresult_error const&) { return nullptr; }
}

inline const Failure noOcr{L"OCR_UNAVAILABLE",
    L"Windows OCR is unavailable. Install an OCR language pack or use an approved screenshot."};
inline const Failure unsafeOcr{L"OCR_UNAVAILABLE",
    L"Windows could not safely mask sensitive controls. Use a snapshot without OCR."};

// Scan the raw tree independently of the caller's node and depth limits.
// Include embedded providers even when they cannot supply actionable UIA refs.
// Never request a name, value or text pattern for this pass.
class OcrMasks {
    std::vector<RECT> regions;
    bool incomplete{};

    void inspect(Element const& node) {
        if (!node) throw unsafeOcr;
        BOOL password{};
        auto known = SUCCEEDED(node->get_CachedIsPassword(&password));
        BString id;
        if (FAILED(node->get_CachedAutomationId(&id.data)) || id.size() > 256 ||
            sensitive(known, password != FALSE, id.text(256))) {
            RECT area{};
            if (FAILED(node->get_CachedBoundingRectangle(&area)) || IsRectEmpty(&area)) throw unsafeOcr;
            regions.push_back(area);
        }
    }
    static BOOL CALLBACK checkEdit(HWND child, LPARAM context) noexcept {
        auto& self = *reinterpret_cast<OcrMasks*>(context);
        try {
            if (GetWindowLongPtrW(child, GWL_STYLE) & ES_PASSWORD) {
                auto cls = lower(windowClass(child));
                if (cls == L"edit" || cls.starts_with(L"richedit")) {
                    RECT area{};
                    if (!GetWindowRect(child, &area) || IsRectEmpty(&area)) throw unsafeOcr;
                    self.regions.push_back(area);
                }
            }
            return TRUE;
        } catch (...) {
            self.incomplete = true;
            return FALSE;
        }
    }
public:
    explicit OcrMasks(HWND hwnd) {
        auto uia = automation();
        com_ptr<IUIAutomationCondition> raw;
        check_hresult(uia->get_RawViewCondition(raw.put()));
        com_ptr<IUIAutomationCacheRequest> cache;
        check_hresult(uia->CreateCacheRequest(cache.put()));
        check_hresult(cache->put_TreeFilter(raw.get()));
        check_hresult(cache->put_TreeScope(TreeScope_Element));
        check_hresult(cache->put_AutomationElementMode(AutomationElementMode_None));
        for (auto key : {UIA_IsPasswordPropertyId, UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId})
            check_hresult(cache->AddProperty(key));

        // Batch the three properties for this window. Large documents would
        // otherwise need two cross-process navigation calls per node.
        Element root;
        check_hresult(uia->ElementFromHandle(hwnd, root.put()));
        if (!root) throw unsafeOcr;
        com_ptr<IUIAutomationElementArray> nodes;
        check_hresult(root->FindAllBuildCache(TreeScope_Subtree, raw.get(), cache.get(), nodes.put()));
        int count{};
        if (!nodes || FAILED(nodes->get_Length(&count)) || count <= 0 || count > 65536) throw unsafeOcr;
        for (int i = 0; i < count; ++i) {
            Element node;
            check_hresult(nodes->GetElement(i, node.put()));
            inspect(node);
        }
        checkEdit(hwnd, reinterpret_cast<LPARAM>(this));
        EnumChildWindows(hwnd, checkEdit, reinterpret_cast<LPARAM>(this));
        if (incomplete) throw unsafeOcr;
    }
    bool matches(OcrMasks const& other) const {
        return std::equal(regions.begin(), regions.end(), other.regions.begin(), other.regions.end(),
            [](RECT const& a, RECT const& b) { return EqualRect(&a, &b) != FALSE; });
    }
    static void mask(std::vector<uint8_t>& pixels, Bounds b, RECT area) {
        // UIA returns physical screen pixels. Pad the edges before downsampling.
        auto x = [&](int64_t v) { return int(std::clamp<int64_t>(v - b.x, 0, b.width)); };
        auto y = [&](int64_t v) { return int(std::clamp<int64_t>(v - b.y, 0, b.height)); };
        int left = x(area.left - 2LL), right = x(area.right + 2LL);
        for (int row = y(area.top - 2LL); row < y(area.bottom + 2LL); ++row)
            memset(pixels.data() + (size_t(row) * b.width + left) * 4, 0, (right - left) * 4);
    }
    void apply(std::vector<uint8_t>& pixels, Bounds b) const {
        for (auto area : regions) mask(pixels, b, area);
    }
};

inline std::vector<uint8_t> maskedWindow(HWND hwnd, Bounds b) {
    try {
        OcrMasks before(hwnd);
        auto pixels = captureWindow(hwnd, b, {0, 0, b.width, b.height});
        OcrMasks after(hwnd);
        checkCapture(hwnd);
        if (boundsOf(hwnd) != b) stale();
        // If a field moved during capture, neither rectangle proves where it was in the frame.
        if (!before.matches(after)) throw unsafeOcr;
        after.apply(pixels, b);
        return pixels;
    } catch (hresult_error const&) { throw unsafeOcr; }
}

// captureWindow has already removed the frameCrop inset. Keep the cached
// boxes in visible-frame pixels and convert to logical units only for JSON.
struct OcrImage {
    Bounds b;
    int width, height;
    OcrImage(Bounds bounds, int limit) : b(bounds) {
        if (limit <= 0) throw noOcr;
        auto scale = std::min(1., double(limit) / std::max(b.width, b.height));
        width = std::max(1, int(std::round(b.width * scale)));
        height = std::max(1, int(std::round(b.height * scale)));
    }
    void fit(std::vector<uint8_t>& pixels) const {
        if (width == b.width && height == b.height) return;
        // Sample in place. Source indices never precede the destination.
        for (int y = 0; y < height; ++y) {
            auto row = size_t(y) * b.height / height * b.width;
            for (int x = 0; x < width; ++x) {
                auto src = row + size_t(x) * b.width / width;
                auto dst = size_t(y) * width + x;
                if (src != dst) memcpy(pixels.data() + dst * 4, pixels.data() + src * 4, 4);
            }
        }
        pixels.resize(size_t(width) * height * 4);
    }
    RECT mapBox(winrt::Windows::Foundation::Rect r) const {
        auto x = [&](double v) { return std::clamp(v * b.width / width, 0., double(b.width)); };
        auto y = [&](double v) { return std::clamp(v * b.height / height, 0., double(b.height)); };
        return {LONG(floor(x(r.X))), LONG(floor(y(r.Y))),
                LONG(ceil(x(r.X + r.Width))), LONG(ceil(y(r.Y + r.Height)))};
    }
};

constexpr unsigned ocrLimit = 200;
inline void addOcrLine(Snapshot& s, Array const& items, hstring const& text, RECT area) {
    if (items.Size() >= ocrLimit || text.empty() || text.size() > 2048 || IsRectEmpty(&area)) return;
    auto ref = L"t" + std::to_wstring(items.Size() + 1);
    Object item;
    put(item, L"ref", ref);
    put(item, L"text", text);
    double scale = s.bounds.scale();
    item.SetNamedValue(L"bounds", rect(area.left / scale, area.top / scale,
        (area.right - area.left) / scale, (area.bottom - area.top) / scale));
    items.Append(item);
    s.ocrRefs.emplace(ref, area);
}

inline Array readOcr(HWND hwnd, Snapshot& s) {
    using namespace winrt::Windows::Graphics::Imaging;
    auto engine = tryOcrEngine();
    if (!engine) throw noOcr;
    auto pixels = maskedWindow(hwnd, s.bounds);
    try {
        OcrImage image(s.bounds, OcrEngine::MaxImageDimension());
        image.fit(pixels);
        auto bitmap = SoftwareBitmap::CreateCopyFromBuffer(CryptographicBuffer::CreateFromByteArray(pixels),
            BitmapPixelFormat::Bgra8, image.width, image.height, BitmapAlphaMode::Ignore);
        auto recognized = engine.RecognizeAsync(bitmap).get();
        Array items;
        for (auto const& line : recognized.Lines()) {
            RECT area{};
            for (auto const& word : line.Words()) {
                auto box = image.mapBox(word.BoundingRect());
                UnionRect(&area, &area, &box);
            }
            addOcrLine(s, items, line.Text(), area);
            if (items.Size() == ocrLimit) break;
        }
        checkCapture(hwnd);
        return items;
    } catch (hresult_error const&) { throw noOcr; }
}
} // namespace tl
