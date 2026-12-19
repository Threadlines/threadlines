#pragma once
#include "masks.h"
#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.Imaging.h>

namespace tl {
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;

inline void checkCapture(HWND hwnd) {
    DWORD affinity{};
    if (IsIconic(hwnd)) unavailable();
    // GetWindowDisplayAffinity can fail for ordinary non-layered windows.
    if (GetWindowDisplayAffinity(hwnd, &affinity)) {
        if (affinity != WDA_NONE) unavailable();
    } else if (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_LAYERED) unavailable();
}

// WGC can include the invisible resize border. Translate only when the
// texture matches the entire outer rectangle and contains the visible frame.
inline Crop frameCrop(Bounds visible, RECT outer, int width, int height, Crop crop) {
    if (width == visible.width && height == visible.height) return crop;
    if (width != outer.right - outer.left || height != outer.bottom - outer.top ||
        visible.x < outer.left || visible.y < outer.top ||
        visible.x + visible.width > outer.right || visible.y + visible.height > outer.bottom)
        unavailable();
    crop.x += visible.x - outer.left;
    crop.y += visible.y - outer.top;
    return crop;
}

inline GraphicsCaptureItem windowItem(HWND hwnd) {
    auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    GraphicsCaptureItem item{nullptr};
    check_hresult(factory->CreateForWindow(hwnd, guid_of<IGraphicsCaptureItem>(), put_abi(item)));
    return item;
}

// Windows can stretch a legacy app's bitmap on screen while PrintWindow still
// uses its original size. Masks and click targets require physical pixels.
inline void checkPrintScale(HWND hwnd, int width, int height) {
    if (GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd)) ==
        DPI_AWARENESS_PER_MONITOR_AWARE) return;
    auto dc = GetWindowDC(hwnd);
    if (!dc) unavailable();
    BITMAP bitmap{};
    auto image = GetCurrentObject(dc, OBJ_BITMAP);
    bool measured = image && GetObjectW(image, sizeof(bitmap), &bitmap) == sizeof(bitmap);
    ReleaseDC(hwnd, dc);
    if (!measured || bitmap.bmWidth != width || bitmap.bmHeight != height) unavailable();
}

// Print only the verified window, never the desktop behind or in front of it.
// PrintWindow renders the outer rectangle, including invisible resize borders.
inline std::vector<uint8_t> printWindow(HWND hwnd, Bounds bounds, Crop crop) {
    checkCapture(hwnd);
    RECT outer{};
    if (!GetWindowRect(hwnd, &outer) || boundsOf(hwnd) != bounds) unavailable();
    auto width = int64_t(outer.right) - outer.left;
    auto height = int64_t(outer.bottom) - outer.top;
    if (width <= 0 || height <= 0 || width > 40'000'000 || width * height > 40'000'000) unavailable();
    checkPrintScale(hwnd, int(width), int(height));
    crop = frameCrop(bounds, outer, int(width), int(height), crop);
    if (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0 ||
        crop.x + int64_t(crop.width) > width || crop.y + int64_t(crop.height) > height) unavailable();

    std::vector<uint8_t> pixels(size_t(crop.width) * crop.height * 4);
    BITMAPINFO info{};
    auto& header = info.bmiHeader;
    header.biSize = sizeof(header);
    header.biWidth = LONG(width);
    header.biHeight = -LONG(height);
    header.biPlanes = 1;
    header.biBitCount = 32;
    void* bits{};
    auto dc = CreateCompatibleDC(nullptr);
    if (!dc) unavailable();
    auto bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
    auto old = bitmap ? SelectObject(dc, bitmap) : nullptr;
    bool printed = old && PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT);
    if (printed) {
        GdiFlush();
        for (int row = 0; row < crop.height; ++row) {
            auto offset = (size_t(crop.y + row) * size_t(width) + crop.x) * 4;
            memcpy(pixels.data() + size_t(row) * crop.width * 4,
                   static_cast<BYTE*>(bits) + offset, size_t(crop.width) * 4);
        }
    }
    if (old) SelectObject(dc, old);
    if (bitmap) DeleteObject(bitmap);
    DeleteDC(dc);
    checkCapture(hwnd);
    RECT current{};
    if (!printed || boundsOf(hwnd) != bounds || !GetWindowRect(hwnd, &current) ||
        !EqualRect(&outer, &current)) unavailable();
    checkPrintScale(hwnd, int(width), int(height));
    for (size_t i = 3; i < pixels.size(); i += 4) pixels[i] = 255;
    return pixels;
}

inline std::vector<uint8_t> printPopup(HWND host, DWORD pid, HWND popup, Bounds b) {
    if (!isOwnedPopup(host, pid, popup)) unavailable();
    auto pixels = printWindow(popup, b, {0, 0, b.width, b.height});
    if (!isOwnedPopup(host, pid, popup)) unavailable();
    return pixels;
}

inline std::vector<uint8_t> captureWindow(HWND hwnd, Bounds bounds, Crop crop, bool popup = false) {
    checkCapture(hwnd);
    if (!GraphicsCaptureSession::IsSupported()) unavailable();
    GraphicsCaptureItem item{nullptr};
    try { item = windowItem(hwnd); }
    catch (hresult_error const&) {
        // Owned popups have a separate fallback that rechecks ownership.
        if (popup || !(GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) throw;
        return printWindow(hwnd, bounds, crop);
    }
    auto size = item.Size();
    RECT outer{};
    if (!GetWindowRect(hwnd, &outer) || boundsOf(hwnd) != bounds ||
        int64_t(size.Width) * size.Height > 40'000'000) unavailable();
    crop = frameCrop(bounds, outer, size.Width, size.Height, crop);

    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    for (auto driver : {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
        if (SUCCEEDED(D3D11CreateDevice(nullptr, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()))) break;
    }
    if (!device) unavailable();
    com_ptr<::IInspectable> inspectable;
    check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(),
                                                       inspectable.put()));
    auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        inspectable.as<Direct3D11::IDirect3DDevice>(), DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size);
    auto session = pool.CreateCaptureSession(item);
    // Leave the OS capture border enabled and keep the default single-window scope.
    try { session.IsCursorCaptureEnabled(false); } catch (hresult_error const&) {}
    session.StartCapture();
    auto deadline = std::chrono::steady_clock::now() + 2500ms;
    Direct3D11CaptureFrame frame{nullptr};
    while (!(frame = pool.TryGetNextFrame())) {
        if (std::chrono::steady_clock::now() >= deadline) unavailable();
        Sleep(12);
    }
    checkCapture(hwnd);
    if (frame.ContentSize().Width != size.Width || frame.ContentSize().Height != size.Height)
        unavailable();
    auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    com_ptr<ID3D11Texture2D> source;
    check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), source.put_void()));
    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    if (desc.Width < UINT(size.Width) || desc.Height < UINT(size.Height)) unavailable();
    desc.Width = crop.width;
    desc.Height = crop.height;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    com_ptr<ID3D11Texture2D> staging;
    check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
    D3D11_BOX box{UINT(crop.x), UINT(crop.y), 0, UINT(crop.x + crop.width),
                  UINT(crop.y + crop.height), 1};
    context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, source.get(), 0, &box);
    std::vector<uint8_t> pixels(size_t(crop.width) * crop.height * 4);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
    for (int row = 0; row < crop.height; ++row)
        memcpy(pixels.data() + size_t(row) * crop.width * 4,
               static_cast<BYTE*>(mapped.pData) + size_t(row) * mapped.RowPitch, size_t(crop.width) * 4);
    context->Unmap(staging.get(), 0);
    frame.Close();
    session.Close();
    pool.Close();
    return pixels;
}

inline std::vector<uint8_t> captureWithPopups(HWND hwnd, Bounds b, Crop crop) {
    auto pid = windowPid(hwnd);
    auto popups = activePopups(hwnd, pid);
    auto pixels = captureWindow(hwnd, b, crop);
    RECT dest{b.x+crop.x, b.y+crop.y, b.x+crop.x+crop.width, b.y+crop.y+crop.height};
    for (auto it = popups.rbegin(); it != popups.rend(); ++it) {
        HWND w = *it;
        if (!isOwnedPopup(hwnd, pid, w)) unavailable();
        checkCapture(w);
        auto box = boundsOf(w);
        RECT src{box.x,box.y,box.x+box.width,box.y+box.height}, hit{};
        if (!IntersectRect(&hit, &dest, &src)) continue;
        if (int64_t(box.width)*box.height > 16000000) unavailable();
        OcrMasks before(w);
        std::vector<uint8_t> layer;
        try { layer = captureWindow(w, box, {0,0,box.width,box.height}, true); }
        catch (hresult_error const&) { layer = printPopup(hwnd, pid, w, box); }
        catch (Failure const&) { layer = printPopup(hwnd, pid, w, box); }
        OcrMasks after(w);
        checkCapture(w);
        if (!isOwnedPopup(hwnd, pid, w) || boundsOf(w) != box || !before.matches(after)) unavailable();
        after.apply(layer, box);
        for (LONG y=hit.top; y<hit.bottom; ++y) {
            auto from = (size_t(y-src.top)*box.width + hit.left-src.left)*4;
            auto to = (size_t(y-dest.top)*crop.width + hit.left-dest.left)*4;
            memcpy(pixels.data()+to, layer.data()+from, size_t(hit.right-hit.left)*4);
        }
    }
    if (activePopups(hwnd, pid) != popups) unavailable();
    return pixels;
}

inline Object screenshot(HWND hwnd, Bounds bounds, Object const& params) {
    using namespace winrt::Windows::Graphics::Imaging;
    using namespace winrt::Windows::Storage::Streams;
    auto crop = cropFor(bounds, params);
    auto budget = std::min(1'200'000u, integer(params, L"maxBytes", 1'200'000));
    if (!budget) invalid();
    auto pixels = captureWithPopups(hwnd, bounds, crop);
    auto w = std::max(1, int(std::round(crop.width / bounds.scale())));
    auto h = std::max(1, int(std::round(crop.height / bounds.scale())));
    for (int attempt = 0; attempt < 10; ++attempt) {
        bool png = attempt == 0;
        double scale = png ? 1.0 : std::pow(0.75, attempt - 1);
        auto outW = std::max(1, int(std::round(w * scale)));
        auto outH = std::max(1, int(std::round(h * scale)));
        InMemoryRandomAccessStream stream;
        auto encoder = BitmapEncoder::CreateAsync(
            png ? BitmapEncoder::PngEncoderId() : BitmapEncoder::JpegEncoderId(), stream).get();
        encoder.SetPixelData(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Ignore,
                             crop.width, crop.height, 96, 96, pixels);
        encoder.BitmapTransform().ScaledWidth(outW);
        encoder.BitmapTransform().ScaledHeight(outH);
        encoder.FlushAsync().get();
        if (stream.Size() > budget) continue;
        auto count = static_cast<uint32_t>(stream.Size());
        DataReader reader(stream.GetInputStreamAt(0));
        if (!count || reader.LoadAsync(count).get() != count) unavailable();
        Object result;
        put(result, L"base64", CryptographicBuffer::EncodeToBase64String(reader.ReadBuffer(count)));
        put(result, L"mimeType", png ? L"image/png" : L"image/jpeg");
        number(result, L"width", outW);
        number(result, L"height", outH);
        number(result, L"logicalWidth", w);
        number(result, L"logicalHeight", h);
        number(result, L"scale", double(outW) / w);
        result.SetNamedValue(L"windowBounds", bounds.logical());
        return result;
    }
    throw Failure{L"SCREENSHOT_TOO_LARGE", L"Could not fit the image within the byte limit."};
}
} // namespace tl
