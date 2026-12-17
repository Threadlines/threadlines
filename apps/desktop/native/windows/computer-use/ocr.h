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
inline std::vector<uint8_t> maskedWindow(HWND hwnd, Bounds b) {
    try {
        OcrMasks before(hwnd);
        auto pixels = captureWithPopups(hwnd, b, {0, 0, b.width, b.height});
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
