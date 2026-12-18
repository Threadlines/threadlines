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
        auto scale = std::min(b.scale() < 1.5 ? 2. : 1., double(limit) / std::max(b.width, b.height));
        width = std::max(1, int(std::round(b.width * scale)));
        height = std::max(1, int(std::round(b.height * scale)));
    }
    void fit(std::vector<uint8_t>& pixels) const {
        if (width == b.width && height == b.height) return;
        if (width > b.width || height > b.height) {
            std::vector<uint8_t> enlarged(size_t(width) * height * 4);
            auto sample = [&](int x, int y) { return &pixels[4 * (size_t(y) * b.width + x)]; };
            auto masked = [](auto p) { return !(p[0] | p[1] | p[2] | p[3]); };
            for (int y = 0; y < height; ++y) {
                double sy = std::clamp((y+.5)*b.height/height-.5,0.,double(b.height-1));
                int y0 = int(sy), y1 = std::min(y0+1,b.height-1);
                for (int x = 0; x < width; ++x) {
                    double sx = std::clamp((x+.5)*b.width/width-.5,0.,double(b.width-1));
                    int x0 = int(sx), x1 = std::min(x0+1,b.width-1);
                    auto a = sample(x0,y0), c = sample(x1,y0), d = sample(x0,y1), e = sample(x1,y1);
                    // Keep every footprint touching a zeroed password pixel black.
                    if (masked(a) || masked(c) || masked(d) || masked(e)) continue;
                    auto dst = &enlarged[4 * (size_t(y) * width + x)];
                    for (int i = 0; i < 4; ++i) {
                        auto top = a[i] + (c[i]-a[i])*(sx-x0);
                        auto bottom = d[i] + (e[i]-d[i])*(sx-x0);
                        dst[i] = uint8_t(std::round(top + (bottom-top)*(sy-y0)));
                    }
                }
            }
            pixels.swap(enlarged);
            return;
        }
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

struct OcrWord { Text text; winrt::Windows::Foundation::Rect box; };
inline void addOcrWords(Snapshot& s, Array const& items, OcrImage const& image,
                        hstring const& line, std::vector<OcrWord> words) {
    std::stable_sort(words.begin(),words.end(),[](auto const& a, auto const& b) { return a.box.X < b.box.X; });
    RECT area{};
    Text text;
    bool split = false;
    for (size_t i = 0; i < words.size(); ++i) {
        auto const& r = words[i].box;
        if (i) {
            auto const& prev = words[i-1].box;
            double gap = r.X - (prev.X + prev.Width);
            if (gap > std::max(12. * image.width / image.b.width, 1.35 * std::max(prev.Height,r.Height))) {
                addOcrLine(s,items,hstring(text),area);
                area = {};
                text.clear();
                split = true;
            }
        }
        auto box = image.mapBox(r);
        UnionRect(&area,&area,&box);
        if (!text.empty()) text += L" ";
        text += words[i].text;
    }
    addOcrLine(s,items,split ? hstring(text) : line,area);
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
            std::vector<OcrWord> words;
            for (auto const& word : line.Words()) words.push_back({Text(word.Text()),word.BoundingRect()});
            addOcrWords(s,items,image,line.Text(),std::move(words));
            if (items.Size() == ocrLimit) break;
        }
        checkCapture(hwnd);
        return items;
    } catch (hresult_error const&) { throw noOcr; }
}
} // namespace tl
