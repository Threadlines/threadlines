// Resolve the stable Node-API exports from the host (Node or Electron).
// The addon takes only a broker PID. Windows still decides whether to allow activation.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdint>

namespace {
using Env = struct napi_env__*;
using Value = struct napi_value__*;
using Info = struct napi_callback_info__*;
template<class F> F api(const char* name) {
    return reinterpret_cast<F>(GetProcAddress(GetModuleHandleW(nullptr), name));
}

Value handoff(Env env, Info info) {
    auto args = api<int (*)(Env, Info, size_t*, Value*, Value*, void**)>("napi_get_cb_info");
    auto number = api<int (*)(Env, Value, uint32_t*)>("napi_get_value_uint32");
    auto boolean = api<int (*)(Env, bool, Value*)>("napi_get_boolean");
    Value arg{}, result{};
    size_t count = 1;
    uint32_t pid{};
    DWORD owner{};
    bool allowed = args && number && !args(env, info, &count, &arg, nullptr, nullptr) &&
        count == 1 && !number(env, arg, &pid) && pid && pid != ASFW_ANY &&
        GetWindowThreadProcessId(GetForegroundWindow(), &owner) &&
        owner == GetCurrentProcessId() && AllowSetForegroundWindow(pid);
    return boolean && !boolean(env, allowed, &result) ? result : nullptr;
}
}

extern "C" __declspec(dllexport) Value napi_register_module_v1(Env env, Value exports) {
    auto create = api<int (*)(Env, const char*, size_t, Value (*)(Env, Info), void*, Value*)>(
        "napi_create_function");
    Value fn{};
    return create && !create(env, "handoff", 7, handoff, nullptr, &fn) ? fn : exports;
}
