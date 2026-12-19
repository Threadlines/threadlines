#pragma once
#include "foreground.h"
#include "overlay.h"
#include <condition_variable>
#include <future>
#include <mutex>
#include <thread>

namespace tl {
// Allow 32,768 escaped UTF-16 units plus the RPC envelope.
constexpr size_t maxRequest = 256 * 1024;
constexpr size_t maxReply = 8 * 1024 * 1024;
struct Reader {
    HANDLE pipe;
    std::string buffer;
    bool line(std::string& result, size_t limit) {
        for (;;) {
            auto end = buffer.find('\n');
            if (end != std::string::npos) {
                if (end > limit) return false;
                result = buffer.substr(0, end);
                buffer.erase(0, end + 1);
                return true;
            }
            if (buffer.size() > limit) return false;
            char chunk[16384];
            DWORD count{};
            if (!ReadFile(pipe, chunk, sizeof(chunk), &count, nullptr) || !count) return false;
            buffer.append(chunk, count);
        }
    }
};
inline bool writeLine(HANDLE pipe, std::string line) {
    line += '\n';
    size_t offset = 0;
    while (offset < line.size()) {
        DWORD n{};
        auto remaining = static_cast<DWORD>(line.size() - offset);
        if (!WriteFile(pipe, line.data() + offset, remaining, &n, nullptr) || !n) return false;
        offset += n;
    }
    return true;
}
// EOF, broken output, owner death and explicit shutdown all pass here.
inline InputState* brokerInput{};
[[noreturn]] inline void exitHelper(UINT status) {
    if (brokerInput) {
        for (int i = 0; i < 8 && !brokerInput->cancel(); ++i) Sleep(5);
    }
    ExitProcess(status);
}
inline void reply(Object const& o) {
    if (!writeLine(GetStdHandle(STD_OUTPUT_HANDLE), to_string(o.Stringify()))) exitHelper(1);
}

inline void pipePair(handle& read, handle& write) {
    HANDLE r{}, w{};
    check_bool(CreatePipe(&r, &w, nullptr, 0));
    read.attach(r);
    write.attach(w);
}

struct Worker {
    handle job{CreateJobObjectW(nullptr, nullptr)};
    handle input, output, process;
    Reader reader{};
    Worker(DWORD owner, bool interact, bool managed = false, bool fg = false, bool launch = false) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check_bool(SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                            &limits, sizeof(limits)));
        handle in, out;
        pipePair(in, input);
        pipePair(output, out);
        reader.pipe = output.get();
        HANDLE handles[] = {in.get(), out.get()};
        for (auto h : handles) check_bool(SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));

        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = in.get();
        startup.StartupInfo.hStdOutput = out.get();
        SIZE_T bytes{};
        InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
        std::vector<BYTE> storage(bytes);
        startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        check_bool(InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &bytes));
        struct Cleanup {
            LPPROC_THREAD_ATTRIBUTE_LIST list;
            ~Cleanup() { DeleteProcThreadAttributeList(list); }
        } cleanup{startup.lpAttributeList};
        // Atomic assignment prevents an orphan even if the broker dies during launch.
        HANDLE group = job.get();
        check_bool(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                             &group, sizeof(group), nullptr, nullptr));
        check_bool(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                             handles, sizeof(handles), nullptr, nullptr));
        wchar_t exe[32768]{};
        if (!GetModuleFileNameW(nullptr, exe, 32768)) blocked();
        auto cmd = L"\"" + Text(exe) + L"\" --worker " + std::to_wstring(owner);
        if (fg) cmd += interact ? L" --foreground" : L" --foreground-off";
        else if (interact) cmd += L" --interaction";
        else if (managed) cmd += L" --managed";
        if (launch) cmd += L" --launch";
        PROCESS_INFORMATION info{};
        check_bool(CreateProcessW(exe, cmd.data(), nullptr, nullptr, TRUE,
            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr,
            &startup.StartupInfo, &info));
        process.attach(info.hProcess);
        CloseHandle(info.hThread);
    }
};

struct Task {
    hstring id;
    std::string line;
    bool writes;
    bool foreground = false;
    uint64_t ticket = 0;
    uint64_t visual = 0;
    hstring overlayId;
    bool launch = false;
};
// Explorer and package providers can block indefinitely. A late call owns only
// its private catalog and pipe. It cannot publish results into another session.
struct LaunchJob {
    enum Phase { preparing, activating, stopped };
    std::atomic<Phase> phase{preparing};
    Text eventName = L"Local\\Threadlines-bind-" + uuid();
    handle stopEvent{CreateEventW(nullptr,TRUE,FALSE,eventName.c_str())};
    // The broker lock serializes stop calls. Keep the activation result across repeat cancellations.
    bool dispatched = false;
    bool stop() {
        if (phase.exchange(stopped) == activating) dispatched = true;
        SetEvent(stopEvent.get());
        return dispatched;
    }
    DWORD owner;
    Task task;
    LaunchCatalog catalog;
    std::shared_ptr<Worker> pipe;
    bool connected = true;
    std::atomic<bool> inPipe{false};

    LaunchJob(DWORD pid, Task const& request, LaunchCatalog const& current, std::shared_ptr<Worker> worker)
        : owner(pid), task(request), catalog(current), pipe(request.writes ? worker : nullptr) {}
    void check() const { if (phase == stopped) throw cancelled; }
    void commitActivation() {
        auto expected = preparing;
        if (!phase.compare_exchange_strong(expected,activating)) throw cancelled;
    }
    std::string run() {
        auto send = [&](const wchar_t* method, Object const& params) {
            // Once stop() has run, no new IPC can start on a detached launch job.
            inPipe = true;
            check();
            auto& child = *pipe;
            Object o, result{nullptr};
            put(o,L"id",task.id);
            put(o,L"method",method);
            o.SetNamedValue(L"params",params);
            std::string line;
            if (!writeLine(child.input.get(),to_string(o.Stringify())) || !child.reader.line(line,maxReply) ||
                !Object::TryParse(to_hstring(line),result) || result.GetNamedString(L"id")!=task.id) {
                connected = false;
                throw cancelled;
            }
            inPipe = false;
            if (!result.GetNamedBoolean(L"ok")) return launchResult(L"UNBOUND");
            return result.GetNamedObject(L"result");
        };
        auto perform = [&]() -> Object {
            hstring id;
            auto r = parse(task.line,id);
            validateLaunch(r);
            if (!stopEvent) blocked();
            check();
            checkIntegrity(GetCurrentProcess());
            checkDesktop();
            if (r.method == L"installed_apps")
                return catalog.discover(launchCandidates(), Text(r.params.GetNamedString(L"query",L"")),[&]{ check(); });
            auto key = Text(r.params.GetNamedString(L"launchId"));
            handle file;
            auto entry = catalog.lookup(key,file);
            if (r.method == L"launch_info") return entry.info(key,true);
            bool bind = r.params.GetNamedBoolean(L"bind",false);
            Activation activation(entry.target,owner);
            if (bind && send(L"_prepare_launch",Object{}).HasKey(L"reason")) blocked();
            // Explorer can take time to answer. Check the live registration and
            // elevation settings again while the signed image is still pinned.
            check();
            catalog.checkRegistration(entry.target);
            checkElevation(entry.target.path);
            checkDesktop();
            check();
            FILETIME now{};
            GetSystemTimeAsFileTime(&now);
            auto pid = activation.run(entry.target,[&]{ commitActivation(); });
            check();
            if (!bind) return launchResult();
            Object params;
            put(params,L"stopEvent",eventName);
            put(params,L"path",entry.target.path);
            put(params,L"bundleId",entry.bundleId);
            put(params,L"publisher",entry.publisher);
            put(params,L"started",std::to_wstring((uint64_t(now.dwHighDateTime)<<32)|now.dwLowDateTime));
            number(params,L"pid",pid);
            number(params,L"explorer",activation.explorer);
            number(params,L"timeoutMs",integer(r.params,L"timeoutMs",8000));
            auto result = send(L"_bind_launch",params);
            check();
            return result;
        };
        Object outcome;
        try { outcome = success(task.id,perform()); }
        catch (Failure const& e) { outcome = error(task.id,phase == activating ? uncertain : e); }
        catch (...) { outcome = error(task.id,phase == activating ? uncertain : unsupported); }
        return to_string(outcome.Stringify());
    }
};
struct Broker {
    DWORD owner;
    const bool foregroundCapable, launchCapable;
    LaunchCatalog catalog;
    bool launchEnabled = false;
    std::shared_ptr<LaunchJob> launch;
    std::weak_ptr<LaunchJob> draining;
    bool foregroundEnabled, inForeground = false, interrupting = false;
    InputState input;
    WindowsOverlay overlay{owner};
    bool interact, managed, writing = false;
    std::mutex lock;
    std::condition_variable wake;
    std::deque<Task> pending;
    std::shared_ptr<Worker> worker;
    hstring running;
    std::chrono::steady_clock::time_point deadline;

    Broker(DWORD pid, bool enabled, bool dynamic = false, bool fg = false, bool launch = false)
        : owner(pid), foregroundCapable(fg), launchCapable(launch), foregroundEnabled(fg && enabled),
          interact(enabled), managed(dynamic || enabled) {}

    // The caller holds the lock. Drop replies from a cancelled worker even
    // if it completed its last read just as Stop arrived.
    void cancel(Failure const& f, std::function<void(Object const&)> const& send = reply) {
        overlay.hide();
        input.cancel();
        // An idle abort must preserve the other grants' window IDs and session.
        if (!running.empty()) {
            bool sent = launch ? launch->stop()
                               : writing || (inForeground && input.sent);
            bool reset = !launch || launch->inPipe.load();
            if (reset && worker) TerminateJobObject(worker->job.get(), 1);
            if (reset) worker.reset();
            auto response = error(running, sent ? uncertain : f);
            flag(response, L"workerReset", reset);
            send(response);
            running.clear();
        }
        for (auto const& task : pending) send(error(task.id, f));
        pending.clear();
        wake.notify_one();
    }
    // Let the MTA finish its current verification. Only discard window IDs
    // if the provider is still stuck after cancellation.
    bool interruptForeground() {
        if (!inForeground || running.empty()) return false;
        input.cancel();
        overlay.hide();
        if (!interrupting) {
            interrupting = true;
            deadline = std::chrono::steady_clock::now() + 1500ms;
        }
        return true;
    }
    void dispatch(std::string const& line, std::function<void(Object const&)> const& send = reply) {
        hstring id;
        try {
            auto r = parse(line, id);
            bool shutdown = r.method == L"shutdown", abort = r.method == L"abort";
            bool control = r.method == L"set_foreground" || r.method == L"cancel_foreground";
            bool enable = r.method == L"set_foreground" && r.params.GetNamedBoolean(L"enabled");
            bool downgrade = managed && r.method == L"set_interaction" && !r.params.GetNamedBoolean(L"enabled");
            // Invalidate tickets before waiting for the FIFO or its reply lock.
            if (abort || shutdown || downgrade || (foregroundCapable && control && !enable)) {
                overlay.hide();
                input.cancel();
            }
            if (r.method == L"overlay_hide") {
                overlay.hide();
                std::lock_guard guard(lock);
                return send(success(id));
            }
            std::lock_guard guard(lock);
            bool fg = foregroundMethod(r.method);
            if (launchCapable && (r.method == L"set_launch" || r.method == L"cancel_launch")) {
                if (r.method == L"set_launch") launchEnabled = r.params.GetNamedBoolean(L"enabled");
                if (!launchEnabled || r.method == L"cancel_launch") {
                    if (launch && !running.empty()) {
                        auto activated = launch->stop();
                        // A blocked Explorer call owns no worker state. Keep the inspection queue moving.
                        if (!launch->inPipe.load()) {
                            send(cancelledLaunch(running,activated));
                            running.clear();
                            wake.notify_one();
                        }
                    }
                    std::erase_if(pending,[&](Task const& task) {
                        if (!task.launch) return false;
                        send(cancelledLaunch(task.id));
                        return true;
                    });
                }
                return send(success(id));
            }
            if (downgrade) foregroundEnabled = false;
            if (downgrade || (foregroundCapable && control && !enable)) interruptForeground();
            if (abort || shutdown || (control && foregroundCapable)) {
                if (abort && interruptForeground()) {
                    for (auto& task : pending) send(error(task.id, cancelled));
                    pending.clear();
                } else if (abort || shutdown) cancel(cancelled, send);
                if (r.method == L"set_foreground") {
                    if (enable && !interact) return send(error(id, unsupported));
                    foregroundEnabled = enable;
                }
                Object result;
                flag(result, L"released", enable ? false : input.finish());
                send(success(id, result));
                if (shutdown) exitHelper(0);
            } else if (r.params.HasKey(L"mode") ||
                       (!readMethod(r.method) && !(interact && mutation(r.method)) &&
                        !(managed && r.method == L"set_interaction") &&
                        !(launchCapable && launchEnabled && launchMethod(r.method)) &&
                        !(fg && interact && foregroundEnabled))) {
                send(error(id, unsupported));
            } else if (pending.size() >= 32) {
                send(error(id, {L"BUSY", L"Too many outstanding requests."}));
            } else {
                // Settings changes share the worker FIFO so refs survive a downgrade.
                if (r.method == L"set_interaction") interact = r.params.GetNamedBoolean(L"enabled");
                Task task{id, line, mutation(r.method) || r.method == L"launch_app", fg, input.epoch.load(),
                          overlay.epoch.load(), r.params.GetNamedString(L"overlayId", L""), launchMethod(r.method)};
                // The worker keeps its foreground capability when the user turns off the setting.
                if (r.method == L"type") {
                    Object call;
                    put(call, L"id", id);
                    put(call, L"method", r.method);
                    flag(r.params, L"_foregroundHint", foregroundEnabled);
                    call.SetNamedValue(L"params", r.params);
                    task.line = to_string(call.Stringify());
                    if (task.line.size() > maxRequest) invalid();
                }
                pending.push_back(std::move(task));
                wake.notify_one();
            }
        } catch (...) {
            std::lock_guard guard(lock);
            send(error(id, {L"INVALID_REQUEST", L"Invalid helper request."}));
        }
    }
    Cue cueFor(Task const& task, Request const& r, HWND hwnd, Object const& target) {
        Cue cue{hwnd, integer(r.params,L"pid")};
        if (task.overlayId.empty() || task.visual != overlay.epoch) return cue;
        cue.click = r.method == L"menu" || r.method == L"click" || r.method == L"foreground_click";
        cue.drag = r.method == L"foreground_drag";
        cue.foreground = task.foreground;
        MONITORINFO info{sizeof(info)};
        if (GetMonitorInfoW(MonitorFromWindow(hwnd,MONITOR_DEFAULTTONEAREST),&info)) {
            Object e;
            put(e,L"event",L"monitor");
            put(e,L"overlayId",task.overlayId);
            coordinates(e,{std::midpoint(info.rcMonitor.left,info.rcMonitor.right),
                           std::midpoint(info.rcMonitor.top,info.rcMonitor.bottom)});
            // Let Electron move the pill away before the human-inactivity wait.
            // Only screen points go to the desktop. Never forward the target object.
            if (target.HasKey(L"x")) {
                auto from = readCoordinates(target);
                auto to = cue.drag ? readCoordinates(target.GetNamedObject(L"end")) : from;
                Array path;
                for (int i=0; i <= (cue.drag ? 12 : 0); ++i) {
                    Object point;
                    coordinates(point,{from.x+MulDiv(to.x-from.x,i,12),from.y+MulDiv(to.y-from.y,i,12)});
                    path.Append(point);
                }
                e.SetNamedValue(L"avoid",path);
            }
            std::lock_guard guard(lock);
            if (task.visual == overlay.epoch) reply(e);
        }
        return cue;
    }
    bool executeWorker(Task const& task, Worker& child, std::string& response) {
        if (!writeLine(child.input.get(),task.line)) return false;
        while (child.reader.line(response,maxReply)) {
            if (!response.starts_with('@')) return true;
            if (task.overlayId.empty() || task.visual != overlay.epoch) continue;
            try {
                hstring id;
                auto r = parse(task.line,id);
                auto target = Object::Parse(to_hstring(response.substr(1)));
                auto hwnd = reinterpret_cast<HWND>(UINT_PTR(std::stoull(Text(target.GetNamedString(L"hwnd")))));
                auto cue = cueFor(task,r,hwnd,target);
                if (target.HasKey(L"x")) cue.point = readCoordinates(target);
                overlay.show(task.visual,cue);
            } catch (...) {} // A visual failure must not affect the worker reply.
        }
        return false;
    }
    // This exchange is private to the worker pipes. Only the broker can
    // inject input, and worker geometry never appears in a public reply.
    bool executeForeground(Task const& task, Worker& child, std::string& response) {
        bool connected = true;
        auto exchange = [&](std::string const& line) {
            std::string data;
            Object o{nullptr};
            if (!writeLine(child.input.get(), line) || !child.reader.line(data, maxReply) ||
                !Object::TryParse(to_hstring(data), o) || o.GetNamedString(L"id") != task.id) {
                connected = false;
                throw cancelled;
            }
            if (!o.GetNamedBoolean(L"ok")) {
                auto details = o.GetNamedObject(L"error");
                throw Failure{Text(details.GetNamedString(L"code")), Text(details.GetNamedString(L"message"))};
            }
            return o.GetNamedObject(L"result");
        };
        auto workerCall = [&](const wchar_t* method, Object const& params) {
            Object call;
            put(call, L"id", task.id);
            put(call, L"method", method);
            call.SetNamedValue(L"params", params);
            exchange(to_string(call.Stringify()));
        };
        Object outcome;
        bool prepared = false;
        auto a = std::make_shared<Activity>();
        ForegroundRun action{owner, input, task.ticket, *a, [&](Object const& params) {
            workerCall(L"_verify", params);
        }};
        try {
            hstring id;
            auto request = parse(task.line, id);
            validateForeground(request);
            input.begin(task.ticket, a);
            checkIntegrity(GetCurrentProcess());
            checkDesktop();
            prepared = true;
            auto info = exchange(task.line);
            input.check(task.ticket, *a);
            InputMonitor monitor(*a,input.history);
            action.pin(integer(request.params, L"pid"), info);
            if (!task.overlayId.empty()) {
                auto cue = cueFor(task,request,action.hwnd,info);
                action.indicate = [&,cue](std::optional<POINT> point) mutable {
                    cue.point = point;
                    overlay.show(task.visual,cue);
                };
            }
            monitor.waitForPause([&]{ action.check(); });
            action.run(request, info);
            action.check();
            outcome = success(task.id);
        } catch (Failure const& e) {
            if (e.code == takeover.code) a->taken = true;
            outcome = error(task.id, input.sent ? uncertain : e);
        } catch (...) {
            outcome = error(task.id, input.sent ? uncertain : unsupported);
        }
        if (!input.finish()) outcome = error(task.id, uncertain);
        // Release the worker's UIA objects and verified process handles even on cancellation.
        if (prepared && connected) {
            try { workerCall(L"_finish", Object{}); }
            catch (...) { connected = false; }
        }
        if (a->taken || a->failed) {
            overlay.hide();
            input.cancel();
            outcome = error(task.id, input.sent ? uncertain : a->taken ? takeover : monitorLost);
            if (a->taken) flag(outcome, L"userTookControl", true);
        } else if (input.epoch != task.ticket)
            outcome = error(task.id, input.sent ? uncertain : cancelled);
        flag(outcome, L"workerReset", false);
        response = to_string(outcome.Stringify());
        return connected;
    }
    static Object cancelledLaunch(hstring const& id, bool activated = false) {
        auto reply = error(id, activated ? uncertain : cancelled);
        flag(reply, L"workerReset", false);
        return reply;
    }
    // The caller holds lock. Never join a stuck COM provider on the RPC thread.
    // Limit detached work to one call and keep the ordinary inspection FIFO usable.
    bool runLaunch(Task const& task, std::unique_lock<std::mutex>& guard, std::string& response) {
        if (!launchEnabled) {
            response = to_string(cancelledLaunch(task.id).Stringify());
            return true;
        }
        if (!draining.expired()) {
            response = to_string(error(task.id,{L"BUSY",L"Windows is still processing a launch request."}).Stringify());
            return true;
        }
        auto job = std::make_shared<LaunchJob>(owner,task,catalog,worker);
        launch = job;
        bool ok = true;
        try {
            std::packaged_task<std::string()> execute([job] {
                init_apartment(apartment_type::multi_threaded);
                struct Apartment { ~Apartment() { uninit_apartment(); } } apartment;
                return job->run();
            });
            auto result = execute.get_future();
            std::thread(std::move(execute)).detach();
            while (!running.empty() && result.wait_for(0ms)!=std::future_status::ready)
                wake.wait_for(guard,10ms);
            if (running.empty()) draining = job;
            else {
                response = result.get();
                if (job->phase==LaunchJob::stopped)
                    response = to_string(cancelledLaunch(task.id,job->dispatched).Stringify());
                ok = job->connected;
                if (ok) catalog = std::move(job->catalog);
            }
        } catch (...) { ok = false; }
        launch.reset();
        return ok;
    }
    void serve() {
        init_apartment(apartment_type::multi_threaded);
        std::unique_lock guard(lock);
        for (;;) {
            wake.wait(guard, [&] { return !pending.empty(); });
            auto task = std::move(pending.front());
            pending.pop_front();
            running = task.id;
            writing = false;
            input.sent = false;
            inForeground = task.foreground;
            interrupting = false;
            deadline = std::chrono::steady_clock::now() + 20s;
            try {
                if (!worker) worker = std::make_shared<Worker>(owner, interact, managed, foregroundCapable, launchCapable);
            } catch (...) {
                cancel({L"HELPER_UNAVAILABLE", L"Windows could not start the inspection worker."});
                continue;
            }
            // From handoff until the reply we cannot prove the provider did not run.
            writing = task.writes;
            auto current = worker;
            std::string response;
            bool ok;
            if (task.launch) {
                ok = runLaunch(task,guard,response);
            } else {
                guard.unlock();
                ok = task.foreground ? executeForeground(task, *current, response) :
                    executeWorker(task,*current,response);
                if (!task.overlayId.empty()) overlay.finish(task.visual);
                guard.lock();
            }
            if (running.empty() || worker != current) continue;
            if (!ok) {
                cancel({L"HELPER_DISCONNECTED", L"The inspection worker exited."});
                continue;
            }
            if ((foregroundCapable || launchCapable) && !task.foreground && !task.launch) {
                hstring id;
                if (parse(task.line, id).method == L"probe") {
                    auto o = Object::Parse(to_hstring(response));
                    if (o.GetNamedBoolean(L"ok")) {
                        flag(o.GetNamedObject(L"result"), L"foregroundEnabled", foregroundEnabled);
                        flag(o.GetNamedObject(L"result"), L"launchEnabled", launchEnabled);
                    }
                    response = to_string(o.Stringify());
                }
            }
            running.clear();
            if (!writeLine(GetStdHandle(STD_OUTPUT_HANDLE), std::move(response))) exitHelper(1);
        }
    }
    void watch(HANDLE parent) {
        init_apartment(apartment_type::multi_threaded);
        for (;;) {
            if (foregroundCapable && input.poll()) overlay.hide();
            if (WaitForSingleObject(parent, foregroundCapable ? 10 : 100) != WAIT_TIMEOUT) exitHelper(0);
            std::unique_lock guard(lock, std::try_to_lock);
            if (guard && !running.empty() && std::chrono::steady_clock::now() >= deadline) {
                if (!interrupting && interruptForeground()) continue;
                cancel({L"TIMEOUT", L"Windows inspection timed out."});
            }
        }
    }
};
} // namespace tl
