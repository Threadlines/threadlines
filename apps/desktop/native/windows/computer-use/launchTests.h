// Included by tests.cpp in its private test namespace.
void launchPolicyTests() {
    auto xml = [](std::string const& s) {
        return manifestXml(reinterpret_cast<BYTE const*>(s.data()),DWORD(s.size()));
    };
    requireAsInvoker(xml("<assembly><requestedExecutionLevel level='asInvoker'/></assembly>"));
    for (auto level : {"requireAdministrator","highestAvailable","asInvoker' uiAccess='true"}) {
        auto manifest = xml(std::string("<assembly><requestedExecutionLevel level='")+level+"'/></assembly>");
        fails(L"TARGET_BLOCKED",[&]{ requireAsInvoker(manifest); });
    }
    for (auto name : {L"Uninstall Demo",L"Modify Demo",L"Demo HELP",L"Repair",L"Setup",L"Remove",L"Readme"})
        require(excludedShortcut(name),"maintenance shortcut");
    require(!excludedShortcut(L"Example Editor.lnk"),"normal shortcut");
    Candidates packaged;
    packagedEntries(xml("<Package><Properties><DisplayName> Example Suite </DisplayName></Properties><Applications>"
        "<Application Id='Core' Executable='Core.exe' EntryPoint='App.Main'/>"
        "<Application Id='Editor' Executable='Bin\\Editor.exe' EntryPoint='Windows.FullTrustApplication'>"
        "<VisualElements DisplayName=' Editor '/></Application>"
        "<Application Id='Modern' Executable='Modern.exe' RuntimeBehavior='packagedClassicApp' TrustLevel='mediumIL'>"
        "<VisualElements DisplayName='ms-resource:Name'/></Application>"
        "<Application Id='Hosted' Executable='Hosted.exe' RuntimeBehavior='windowsApp' TrustLevel='mediumIL'/>"
        "</Applications></Package>"),L"C:\\Fixture",L"Family",L"Package",packaged);
    require(packaged.size()==2 && packaged.front().aumid==L"Family!Editor" && packaged.back().aumid==L"Family!Modern","exclude CoreWindow apps");

    require(packaged.front().displayName==L"Editor" && packaged.back().displayName==L"Example Suite","package labels");
    require(!launchDenied({L"Rockstar Games Launcher Patcher.exe"}), "launcher patcher remains eligible");
    for (auto exe : {L"unins000.exe",L"Remove Uninstaller",L"setup.exe",L"Installer",L"Adobe Update",
                     L"TeamsUpdater.exe",L"Squirrel.exe",L"CrashReporter",L"crashpad_handler.exe",L"Helper.exe",
                     L"EA Error Reporter",L"ErrorReporter.exe",L"Bug Reporter",L"BugReporter.exe",
                     L"SETLANG",L"msoadfsb",L"MSOXMLED",L"AcrobatInfo.exe",L"EISRegistration",L"elevation_service",
                     L"cmd.exe",L"powershell.exe",L"pwsh.exe",L"wscript.exe",L"cscript.exe",
                     L"mshta.exe",L"rundll32.exe",L"explorer.exe",L"msedge.exe",L"1password.exe",
                     L"threadlines.exe",L"ApplicationFrameHost.exe",L"SystemSettings.exe",
                     L"WT.EXE",L"regsvr32.exe",L"mintty.exe",L"pythonw.exe",L"git-bash.exe"}) {
        for (auto field : {&Metadata::filename,&Metadata::original,&Metadata::product,
                           &Metadata::description,&Metadata::family,&Metadata::aumid}) {
            Metadata m;
            m.*field = exe;
            require(launchDenied(m),"blocked launch identity");
        }
    }
    wchar_t dir[MAX_PATH]{}, path[MAX_PATH]{};
    require(GetSystemDirectoryW(dir,MAX_PATH) && GetModuleFileNameW(nullptr,path,MAX_PATH),"system paths");
    auto gui = Text(dir)+L"\\notepad.exe";
    auto file = pinLocalFile(gui);
    requireGuiImage(file.get());
    auto console = pinLocalFile(path);
    fails(L"TARGET_BLOCKED",[&]{ requireGuiImage(console.get()); });
    require(verifiedPublisher(path,console.get()).empty(),"test executable must be unsigned");
    auto link = launchCom<IShellLinkW>(CLSID_ShellLink);
    check_hresult(link->SetPath(gui.c_str()));
    auto resolved = linkTarget(link.get());
    require(lower(resolved)==lower(gui),"plain shortcut");
    check_hresult(link->SetArguments(L"file.txt"));
    fails(L"TARGET_BLOCKED",[&]{ linkTarget(link.get()); });
    link = launchCom<IShellLinkW>(CLSID_ShellLink);
    check_hresult(link->SetPath(gui.c_str()));
    auto data = link.as<IShellLinkDataList>();
    DWORD flags{};
    check_hresult(data->GetFlags(&flags));
    check_hresult(data->SetFlags(flags|SLDF_RUNAS_USER));
    fails(L"TARGET_BLOCKED",[&]{ linkTarget(link.get()); });
    for (auto ext : {L".bat",L".cmd",L".ps1",L".vbs",L".js",L".msc",L".cpl",L".scr"}) {
        auto script = launchCom<IShellLinkW>(CLSID_ShellLink);
        check_hresult(script->SetPath((Text(dir)+L"\\example"+ext).c_str()));
        fails(L"TARGET_BLOCKED",[&]{ linkTarget(script.get()); });
    }
    for (auto invalidPath : {L"\\\\remote\\share\\tool.exe",L"https://example.org/a.exe",
                             L"C:\\folder\\..\\a.exe",L"C:\\a.exe:stream.exe"})
        require(!localPath(invalidPath),"nonlocal or ambiguous path");
    LaunchCatalog catalog;
    handle pin;
    fails(L"TARGET_NOT_FOUND",[&]{ catalog.lookup(uuid(),pin); });
    Object raw;
    put(raw,L"launchId",uuid());
    for (auto key : {L"path",L"arguments",L"command",L"resolvedTarget",L"aumid"}) {
        put(raw,key,L"x");
        fails(L"INVALID_REQUEST",[&]{ validateLaunch({L"launch_app",raw}); });
        raw.Remove(key);
    }
    Parents before{{2,1}}, after{{2,1},{3,1},{4,2}};
    require(!newLaunchProcess(2,2,0,after,before) && !newLaunchProcess(2,0,1,after,before) &&
            !newLaunchProcess(4,0,1,after,before) && !newLaunchProcess(4,3,0,after,before) &&
            newLaunchProcess(3,0,1,after,before) && newLaunchProcess(4,4,0,after,before),
            "bind only new Explorer children or the exact activation PID");
    Broker broker(GetCurrentProcessId(),true,true,true);
    for (auto method : {"installed_apps","launch_info","launch_app","_bind_launch","_prepare_launch"}) {
        broker.dispatch(std::string("{\"id\":\"test\",\"method\":\"")+method+"\"}",[](Object const& o) {
            require(o.GetNamedObject(L"error").GetNamedString(L"code")==L"UNSUPPORTED_ACTION","launch gate");
        });
        require(broker.pending.empty(),"launch methods disabled by default");
    }
    std::cout << "Native launch policy passed" << std::endl;
}

void launchDiscoveryTest() {
    auto candidates = launchCandidates();
    LaunchCatalog catalog;
    auto rows = catalog.discover(candidates,L"",[]{}).GetNamedArray(L"apps");
    std::cout << "Launch discovery: " << candidates.size() << " candidates, " << rows.Size()
              << " signed GUI apps" << std::endl;
    if (GetEnvironmentVariableW(L"GITHUB_ACTIONS",nullptr,0))
        require(rows.Size()>0,"expected installed signed apps");
    std::set<Text> bundles;
    for (auto const& row : rows) {
        auto info = row.GetObject();
        require(!info.GetNamedString(L"publisher").empty() &&
                bundles.insert(Text(info.GetNamedString(L"bundleId"))).second,"deduplicated signed apps");
    }
    if (rows.Size()) {
        auto info = rows.GetObjectAt(0);
        Text key(info.GetNamedString(L"launchId"));
        handle pin;
        auto fresh = catalog.lookup(key,pin);
        require(fresh.bundleId==info.GetNamedString(L"bundleId"),"revalidate launch");
        auto duplicate = fresh.target;
        duplicate.source = L"app_paths";
        auto listing = catalog.discover({fresh.target,duplicate},fresh.appName,[]{}).GetNamedArray(L"apps");
        require(listing.Size()==1 && listing.GetObjectAt(0).GetNamedString(L"launchId")==key &&
                Text(info.GetNamedString(L"resolvedTarget")).find(L'\\')==Text::npos &&
                fresh.info(key,true).GetNamedString(L"resolvedTarget")==fresh.target.path,
                "stable IDs and local approval path");
        // Exercise path deduplication and package identity separately. Only
        // discovery sees these synthetic manifest entries. Nothing is launched.
        LaunchSource one{fresh.target.path,L"package",L"Fixture",L"Fixture!First",L"Fixture",L"First"};
        auto two = one;
        two.aumid = L"Fixture!Second";
        two.displayName = L"Second";
        LaunchCatalog shared;
        auto apps = shared.discover({one,two,duplicate},L"",[]{}).GetNamedArray(L"apps");
        require(apps.Size()==2 && apps.GetObjectAt(1).GetNamedString(L"appName")==L"Second",
                "shared exe has two distinct package entries");
        two.displayName = L"Uninstall";
        require(shared.discover({two},L"",[]{}).GetNamedArray(L"apps").Size()==0,
                "cached exe cannot override changed package metadata");
        key.front() = key.front()==L'a' ? L'b' : L'a';
        fails(L"TARGET_NOT_FOUND",[&]{ catalog.lookup(key,pin); });
    }
    bool desktop = false;
    try {
        if (auto window = GetShellWindow()) desktop = bool(explorerShell(windowPid(window)));
    } catch (...) {}
    std::cout << "Explorer desktop dispatch available: " << desktop << std::endl;
}

int launchTestWorker(DWORD owner) {
    Inspection inspector(owner,false,false,false,true);
    Reader input{GetStdHandle(STD_INPUT_HANDLE)};
    std::string line;
    while (input.line(line,maxRequest)) reply(respond(inspector,line));
    return 0;
}

void launchCancelTest() {
    // Use a worker blocked in its pipe read. Even a worker which never answers
    // the private bind request must not hold up abort.
    Broker broker(GetCurrentProcessId(),false,true,false,true);
    std::vector<Object> replies;
    auto send = [&](Object const& o){ replies.push_back(o); };
    broker.dispatch(R"({"id":"off","method":"launch_app"})",send);
    require(!replies.back().GetNamedBoolean(L"ok"),"launch starts disabled");
    broker.dispatch(R"({"id":"on","method":"set_launch","params":{"enabled":true}})",send);
    require(broker.launchEnabled && !broker.interact,"independent launch");
    replies.clear();
    auto child = std::make_shared<Worker>(broker.owner,false,false,false,true);
    broker.worker = child;
    broker.running = L"binding";
    broker.launch = std::make_shared<LaunchJob>(broker.owner,Task{L"binding","",true},broker.catalog,child);
    broker.launch->commitActivation();
    broker.launch->inPipe = true;
    broker.dispatch(R"({"id":"off","method":"set_launch","params":{"enabled":false}})",send);
    require(broker.worker==child && WaitForSingleObject(child->process.get(),0)==WAIT_TIMEOUT &&
            WaitForSingleObject(broker.launch->stopEvent.get(),0)==WAIT_OBJECT_0,
            "disabling launch must interrupt binding without resetting inspection");
    broker.dispatch(R"({"id":"on","method":"set_launch","params":{"enabled":true}})",send);
    replies.clear();
    broker.running = L"verify";
    broker.launch = std::make_shared<LaunchJob>(broker.owner,Task{L"verify","",true},broker.catalog,child);
    broker.dispatch(R"({"id":"stop","method":"cancel_launch"})",send);
    require(broker.running.empty() && replies.size()==2 && !replies[0].GetNamedBoolean(L"workerReset") &&
            replies[0].GetNamedObject(L"error").GetNamedString(L"code")==cancelled.code,
            "interrupt stalled verification before activation without resetting inspection");
    replies.clear();
    broker.running = L"listing";
    broker.launch = std::make_shared<LaunchJob>(broker.owner,Task{L"listing","",false},broker.catalog,child);
    broker.cancel({L"TIMEOUT",L""},[](Object const& o){
        require(!o.GetNamedBoolean(L"workerReset"),"discovery timeout discarded live window IDs");
    });
    fails(L"ABORTED",[&]{ broker.launch->commitActivation(); });
    require(broker.worker==child && WaitForSingleObject(child->process.get(),0)==WAIT_TIMEOUT,
            "read-only launch work must not reset inspector");
    broker.running = L"binding";
    broker.launch = std::make_shared<LaunchJob>(broker.owner,Task{L"binding","",true},broker.catalog,child);
    broker.launch->commitActivation();
    broker.launch->inPipe = true;
    broker.writing = true;
    broker.dispatch(R"({"id":"next","method":"launch_app","params":{}})");
    broker.dispatch(R"({"id":"stop","method":"abort"})",[&](Object const& o){ replies.push_back(o); });
    require(replies.size()==3 && replies[0].GetNamedObject(L"error").GetNamedString(L"code")==L"OUTCOME_UNKNOWN" &&
            !replies[1].GetNamedBoolean(L"ok") && replies[2].GetNamedBoolean(L"ok") &&
            WaitForSingleObject(child->process.get(),2000)==WAIT_OBJECT_0,"cancel launch and queued activation");
    broker.launch.reset();
    replies.clear();
    broker.dispatch(R"({"id":"queued","method":"launch_app"})",send);
    broker.dispatch(R"({"id":"disable","method":"set_launch","params":{"enabled":false}})",send);
    broker.dispatch(R"({"id":"denied","method":"launch_app"})",send);
    require(replies.size()==3 && replies.front().GetNamedString(L"id")==L"queued" &&
            !replies.front().GetNamedBoolean(L"ok") && !replies.back().GetNamedBoolean(L"ok") &&
            broker.pending.empty(),"launch downgrade");
}

void liveLaunchTest() {
    if (!GetEnvironmentVariableW(L"GITHUB_ACTIONS",nullptr,0) &&
        !GetEnvironmentVariableW(L"THREADLINES_TEST_LAUNCH",nullptr,0)) return;
    try { checkIntegrity(GetCurrentProcess()); checkDesktop(); }
    catch (Failure const& e) {
        std::cout << "Live launch skipped: " << to_string(e.code) << std::endl;
        return;
    }
    if (!GetShellWindow()) {
        std::cout << "Live launch skipped: no interactive Explorer desktop" << std::endl;
        return;
    }
    wchar_t dir[MAX_PATH]{};
    require(GetSystemDirectoryW(dir,MAX_PATH),"system folder");
    auto owner = GetCurrentProcessId();
    handle launched;
    struct Cleanup {
        handle& app;
        ~Cleanup() { if (app && WaitForSingleObject(app.get(),0)==WAIT_TIMEOUT) TerminateProcess(app.get(),0); }
    } cleanup{launched};
    {
        Broker broker(owner,true,false,false,true);
        broker.worker = std::make_shared<Worker>(owner,false,false,false,true);
        auto& worker = *broker.worker;
        Candidates candidates;
        for (auto name : {L"\\charmap.exe",L"\\notepad.exe"})
            candidates.push_back({Text(dir)+name,L"start_menu"});
        auto apps = broker.catalog.discover(candidates,L"",[]{}).GetNamedArray(L"apps");
        if (!apps.Size()) {
            std::cout << "Live launch skipped: no eligible signed system fixture" << std::endl;
            return;
        }
        auto app = apps.GetObjectAt(0);
        require(app.GetNamedString(L"publisher")==L"Microsoft Corporation" ||
                app.GetNamedString(L"publisher")==L"Microsoft Windows","system signer");
        auto before = processParents();
        Object request, params;
        put(request,L"id",L"test");
        put(request,L"method",L"launch_app");
        put(params,L"launchId",app.GetNamedString(L"launchId"));
        flag(params,L"bind",true);
        request.SetNamedValue(L"params",params);
        std::string output;
        broker.launchEnabled = true;
        broker.running = L"test";
        std::unique_lock guard(broker.lock);
        require(broker.runLaunch({L"test",to_string(request.Stringify()),true},guard,output),"live launch pipe");
        guard.unlock();
        auto response = Object::Parse(to_hstring(output));
        require(response.GetNamedBoolean(L"ok"),"live Explorer launch");
        auto result = response.GetNamedObject(L"result");
        require(result.GetNamedBoolean(L"bound"),"live window did not bind");
        auto pid = integer(result,L"pid");
        auto parents = processParents();
        require(pid && !before.contains(pid) && !belongsToOwner(pid,owner,parents) &&
                parents.at(pid)==windowPid(GetShellWindow()),"launched by Explorer");
        launched.attach(OpenProcess(SYNCHRONIZE|PROCESS_TERMINATE|PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid));
        require(bool(launched) && identify(pid,owner,parents,L"").bundleId==app.GetNamedString(L"bundleId"),
                "bound process identity");
        put(request,L"method",L"snapshot");
        request.SetNamedValue(L"params",result);
        require(broker.executeWorker({L"test",to_string(request.Stringify()),false},worker,output) &&
                Object::Parse(to_hstring(output)).GetNamedBoolean(L"ok"),"snapshot bound window");
    }
    require(WaitForSingleObject(launched.get(),300)==WAIT_TIMEOUT,"app must survive worker teardown");
    std::cout << "Live Explorer activation, new window binding, snapshot and survival passed" << std::endl;
}
