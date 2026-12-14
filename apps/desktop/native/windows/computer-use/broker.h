#pragma once
#include "common.h"
#include <condition_variable>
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
inline void reply(Object const& o) {
    if (!writeLine(GetStdHandle(STD_OUTPUT_HANDLE), to_string(o.Stringify()))) ExitProcess(1);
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
    Worker(DWORD owner, bool interact, bool managed = false) {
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
        if (interact) cmd += L" --interaction";
        else if (managed) cmd += L" --managed";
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
};
struct Broker {
    DWORD owner;
    bool interact, managed, writing = false;
    std::mutex lock;
    std::condition_variable wake;
    std::deque<Task> pending;
    std::shared_ptr<Worker> worker;
    hstring running;
    std::chrono::steady_clock::time_point deadline;

    Broker(DWORD pid, bool enabled, bool dynamic = false)
        : owner(pid), interact(enabled), managed(dynamic || enabled) {}

    // The caller holds the lock. Drop replies from a cancelled worker even
    // if it completed its last read just as Stop arrived.
    void cancel(Failure const& f, std::function<void(Object const&)> const& send = reply) {
        // An idle abort must preserve the other grants' window IDs and session.
        if (!running.empty()) {
            if (worker) TerminateJobObject(worker->job.get(), 1);
            worker.reset();
            auto response = error(running, writing ? uncertain : f);
            flag(response, L"workerReset", true);
            send(response);
            running.clear();
        }
        for (auto const& task : pending) send(error(task.id, f));
        pending.clear();
    }
    void dispatch(std::string const& line) {
        std::lock_guard guard(lock);
        hstring id;
        try {
            auto r = parse(line, id);
            if (r.method == L"abort" || r.method == L"shutdown") {
                cancel({L"ABORTED", L"Inspection cancelled."});
                reply(success(id));
                if (r.method == L"shutdown") ExitProcess(0);
            } else if (!readMethod(r.method) && !(interact && mutation(r.method)) &&
                       !(managed && r.method == L"set_interaction")) {
                reply(error(id, unsupported));
            } else if (pending.size() >= 32) {
                reply(error(id, {L"BUSY", L"Too many outstanding requests."}));
            } else {
                // Settings changes share the worker FIFO so refs survive a downgrade.
                if (r.method == L"set_interaction") interact = r.params.GetNamedBoolean(L"enabled");
                pending.push_back({id, line, mutation(r.method)});
                wake.notify_one();
            }
        } catch (...) {
            reply(error(id, {L"INVALID_REQUEST", L"Invalid helper request."}));
        }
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
            deadline = std::chrono::steady_clock::now() + 20s;
            try {
                if (!worker) worker = std::make_shared<Worker>(owner, interact, managed);
            } catch (...) {
                cancel({L"HELPER_UNAVAILABLE", L"Windows could not start the inspection worker."});
                continue;
            }
            // From handoff until the reply we cannot prove the provider did not run.
            writing = task.writes;
            auto current = worker;
            guard.unlock();
            std::string response;
            bool ok = writeLine(current->input.get(), task.line) && current->reader.line(response, maxReply);
            guard.lock();
            if (worker != current) continue;
            if (!ok) {
                cancel({L"HELPER_DISCONNECTED", L"The inspection worker exited."});
                continue;
            }
            running.clear();
            if (!writeLine(GetStdHandle(STD_OUTPUT_HANDLE), std::move(response))) ExitProcess(1);
        }
    }
    void watch(HANDLE parent) {
        init_apartment(apartment_type::multi_threaded);
        for (;;) {
            if (WaitForSingleObject(parent, 100) != WAIT_TIMEOUT) ExitProcess(0);
            std::unique_lock guard(lock, std::try_to_lock);
            if (guard && !running.empty() && std::chrono::steady_clock::now() >= deadline)
                cancel({L"TIMEOUT", L"Windows inspection timed out."});
        }
    }
};
} // namespace tl
