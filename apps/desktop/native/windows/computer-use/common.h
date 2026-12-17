#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <objbase.h>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Security.Cryptography.h>
#include <winrt/Windows.Security.Cryptography.Core.h>
#include <winrt/Windows.Storage.Streams.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace tl {
using namespace winrt;
using namespace winrt::Windows::Data::Json;
using winrt::Windows::Security::Cryptography::CryptographicBuffer;
using Object = JsonObject;
using Array = JsonArray;
using Text = std::wstring;
using namespace std::chrono_literals;

struct Failure {
    Text code, message;
};
[[noreturn]] inline void invalid() {
    throw Failure{L"INVALID_REQUEST", L"Invalid helper request."};
}
[[noreturn]] inline void blocked() {
    throw Failure{L"TARGET_BLOCKED", L"This application or window is protected."};
}
[[noreturn]] inline void stale() {
    throw Failure{L"TARGET_NOT_FOUND", L"Window changed or closed. Select it again."};
}
[[noreturn]] inline void unavailable() {
    throw Failure{L"WINDOW_NOT_CAPTURABLE", L"Windows could not capture this window."};
}

inline void put(Object const& o, const wchar_t* k, winrt::param::hstring const& v) {
    o.SetNamedValue(k, JsonValue::CreateStringValue(v));
}
inline void flag(Object const& o, const wchar_t* k, bool v) {
    o.SetNamedValue(k, JsonValue::CreateBooleanValue(v));
}
inline void number(Object const& o, const wchar_t* k, double v) {
    o.SetNamedValue(k, JsonValue::CreateNumberValue(v));
}
inline uint32_t integer(Object const& o, const wchar_t* k, uint32_t fallback = 0) {
    if (!o.HasKey(k)) return fallback;
    auto v = o.GetNamedNumber(k);
    if (!(v >= 0 && v <= UINT32_MAX && std::floor(v) == v)) invalid();
    return static_cast<uint32_t>(v);
}
inline Object rect(double x, double y, double width, double height) {
    Object o;
    number(o, L"x", x);
    number(o, L"y", y);
    number(o, L"width", width);
    number(o, L"height", height);
    return o;
}
inline Text uuid() {
    GUID guid{};
    check_hresult(CoCreateGuid(&guid));
    wchar_t text[40]{};
    StringFromGUID2(guid, text, 40);
    return Text(text + 1, 36);
}
inline Text lower(Text s) {
    if (!s.empty()) CharLowerBuffW(s.data(), static_cast<DWORD>(s.size()));
    return s;
}
inline Text digest(winrt::Windows::Storage::Streams::IBuffer const& input) {
    using namespace winrt::Windows::Security::Cryptography::Core;
    auto algorithm = HashAlgorithmProvider::OpenAlgorithm(HashAlgorithmNames::Sha256());
    return lower(CryptographicBuffer::EncodeToHexString(algorithm.HashData(input)).c_str());
}
inline Text hashText(Text const& text) {
    return digest(CryptographicBuffer::ConvertStringToBinary(text,
        winrt::Windows::Security::Cryptography::BinaryStringEncoding::Utf8));
}
inline const Failure uncertain{L"OUTCOME_UNKNOWN",
    L"The action may have changed the window. Inspect it before trying again."};
inline Object error(hstring const& id, Failure const& failure) {
    Object response, details;
    put(response, L"id", id);
    flag(response, L"ok", false);
    put(details, L"code", failure.code);
    put(details, L"message", failure.message);
    flag(details, L"retryable", false);
    if (failure.code == uncertain.code) flag(details, L"inspectBeforeRetry", true);
    response.SetNamedValue(L"error", details);
    return response;
}

struct Request {
    hstring method;
    Object params;
};
inline Request parse(std::string const& line, hstring& id) {
    Object o{nullptr};
    if (!Object::TryParse(to_hstring(line), o)) invalid();
    auto key = o.GetNamedString(L"id");
    if (key.empty() || key.size() > 128) invalid();
    id = key;
    Request r{o.GetNamedString(L"method"), Object{}};
    if (o.HasKey(L"params")) r.params = o.GetNamedObject(L"params");
    return r;
}
inline Object success(hstring const& id, Object const& result = Object{}) {
    Object response;
    put(response, L"id", id);
    flag(response, L"ok", true);
    response.SetNamedValue(L"result", result);
    return response;
}
inline bool readMethod(hstring const& method) {
    return method == L"probe" || method == L"apps" || method == L"app_windows" ||
           method == L"snapshot" || method == L"screenshot" || method == L"window_info";
}
inline bool mutation(hstring const& method) {
    return method == L"menu" || method == L"click" || method == L"type" || method == L"scroll";
}
inline const Failure unsupported{L"UNSUPPORTED_ACTION", L"Unsupported Windows action or options."};

struct Bounds {
    int x, y, width, height;
    UINT dpi;
    double scale() const { return dpi / 96.0; }
    Object logical() const {
        return rect(x / scale(), y / scale(), width / scale(), height / scale());
    }
    bool operator==(Bounds const&) const = default;
};
struct Crop {
    int x, y, width, height;
};
inline Crop cropFor(Bounds b, Object const& params) {
    if (!params.HasKey(L"crop")) return {0, 0, b.width, b.height};
    auto c = params.GetNamedObject(L"crop");
    double x = c.GetNamedNumber(L"x") * b.scale();
    double y = c.GetNamedNumber(L"y") * b.scale();
    double w = c.GetNamedNumber(L"width") * b.scale();
    double h = c.GetNamedNumber(L"height") * b.scale();
    if (!(x >= 0 && y >= 0 && w >= 1 && h >= 1 &&
          x + w <= b.width + 0.00001 && y + h <= b.height + 0.00001)) invalid();
    auto left = static_cast<int>(std::round(x)), top = static_cast<int>(std::round(y));
    return {left, top, static_cast<int>(std::round(x + w)) - left,
            static_cast<int>(std::round(y + h)) - top};
}
} // namespace tl
