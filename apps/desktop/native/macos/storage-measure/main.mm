// threadlines-storage-measure: reads how much space folders take on a Mac.
//
// Node cannot tell when APFS files share their blocks, so it reports far more
// than deleting a folder gives back. This does the same walk as
// apps/server/src/storage/measure/walk.ts with getattrlistbulk, which also
// returns each file's private size and clone family. Keep the two in step.
//
// One JSON request per line on stdin, one JSON message per line on stdout. It
// exits as soon as stdin closes, so it never outlives the server.

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/vnode.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;

constexpr auto kProgressInterval = std::chrono::milliseconds(250);
constexpr size_t kBufferBytes = 128 * 1024;
constexpr rlim_t kOpenFiles = 10240;

struct Entry {
  std::string name;
  uint64_t fileId = 0;
  uint32_t type = VNON;
  uint32_t flags = 0;
  uint32_t mountStatus = 0;
  uint32_t links = 1;
  uint64_t allocated = 0;
  uint64_t privateBytes = 0;
  uint64_t cloneId = 0;
  uint32_t cloneCount = 0;
};

struct CloneFamily {
  uint32_t seen = 0;
  uint64_t shared = 0;
};

/** One folder reported on its own: the request, a child or a named folder. */
struct Scope {
  std::string path;
  bool freed = false;
  bool failed = false;
  uint64_t bytes = 0;
  uint64_t files = 0;
  uint64_t unreadable = 0;
  std::unordered_map<uint64_t, uint32_t> links;
  std::unordered_map<uint64_t, CloneFamily> families;

  void addFile(const Entry& entry) {
    if (entry.type != VLNK) files += 1;
    if (entry.links <= 1) {
      addContents(entry);
      return;
    }
    const uint32_t seen = ++links[entry.fileId];
    if (!freed) {
      if (seen == 1) addContents(entry);
    } else if (seen == entry.links) {
      links.erase(entry.fileId);
      addContents(entry);
    }
  }

  void addContents(const Entry& entry) {
    if (!freed) {
      bytes += entry.allocated;
      return;
    }
    bytes += entry.privateBytes;
    if (entry.cloneCount <= 1 || entry.allocated <= entry.privateBytes) return;
    // Blocks shared by clones come back once the last clone goes, as with hard links.
    CloneFamily& family = families[entry.cloneId];
    family.seen += 1;
    family.shared = std::max(family.shared, entry.allocated - entry.privateBytes);
    if (family.seen == entry.cloneCount) {
      bytes += family.shared;
      families.erase(entry.cloneId);
    }
  }

  void finish() {
    links = {};
    families = {};
  }
};

struct Request {
  long long id = 0;
  std::string path;
  bool freed = false;
  bool children = false;
  std::unordered_set<std::string> folderNames;
  std::unordered_set<uint64_t> skippedFolders;
  std::set<std::pair<uint64_t, std::string>> skippedFiles;
};

struct Folder {
  std::string name;
  uint64_t fileId = 0;
};

struct Frame {
  int fd = -1;
  std::string path;
  std::vector<Folder> folders;
  size_t next = 0;
  Scope* child = nullptr;
  Scope* named = nullptr;
  bool ownsChild = false;
  bool ownsNamed = false;
};

void writeLine(NSDictionary* message) {
  NSData* data = [NSJSONSerialization dataWithJSONObject:message options:0 error:nil];
  if (data == nil) return;
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

NSString* text(const std::string& value) {
  NSString* decoded = [[NSString alloc] initWithBytes:value.data()
                                               length:value.size()
                                             encoding:NSUTF8StringEncoding];
  return decoded ?: @"";
}

bool isGone(int error) { return error == ENOENT || error == ENOTDIR || error == ELOOP; }

template <typename T>
T take(const char*& cursor) {
  T value;
  memcpy(&value, cursor, sizeof(T));
  cursor += sizeof(T);
  return value;
}

/** False when the entry could not be read. The order of the reads is the kernel's packing order. */
bool parseEntry(const char* record, Entry& entry, int& error) {
  const char* cursor = record + sizeof(uint32_t);
  const auto returned = take<attribute_set_t>(cursor);
  error = 0;
  if (returned.commonattr & ATTR_CMN_ERROR) error = static_cast<int>(take<uint32_t>(cursor));
  if (returned.commonattr & ATTR_CMN_NAME) {
    const char* base = cursor;
    const auto reference = take<attrreference_t>(cursor);
    entry.name.assign(base + reference.attr_dataoffset);
  }
  if (error != 0) return false;
  if (returned.commonattr & ATTR_CMN_OBJTYPE) entry.type = take<fsobj_type_t>(cursor);
  if (returned.commonattr & ATTR_CMN_FLAGS) entry.flags = take<uint32_t>(cursor);
  if (returned.commonattr & ATTR_CMN_FILEID) entry.fileId = take<uint64_t>(cursor);
  if (returned.dirattr & ATTR_DIR_MOUNTSTATUS) entry.mountStatus = take<uint32_t>(cursor);
  if (returned.dirattr & ATTR_DIR_ALLOCSIZE) entry.allocated = take<off_t>(cursor);
  if (returned.fileattr & ATTR_FILE_LINKCOUNT) entry.links = take<uint32_t>(cursor);
  if (returned.fileattr & ATTR_FILE_ALLOCSIZE) entry.allocated = take<off_t>(cursor);
  // Volumes without clones return no private size: every block is the file's own.
  entry.privateBytes = entry.allocated;
  if (returned.forkattr & ATTR_CMNEXT_PRIVATESIZE) {
    entry.privateBytes = std::min<uint64_t>(take<off_t>(cursor), entry.allocated);
  }
  if (returned.forkattr & ATTR_CMNEXT_CLONEID) entry.cloneId = take<uint64_t>(cursor);
  if (returned.forkattr & ATTR_CMNEXT_CLONE_REFCNT) entry.cloneCount = take<uint32_t>(cursor);
  if (entry.type == VDIR) entry.privateBytes = entry.allocated;
  return true;
}

class Walk {
 public:
  explicit Walk(const Request& request) : request_(request) {}

  /** Null when this volume can't be read this way, which leaves it to the Node walk. */
  NSDictionary* run() {
    root_.path = request_.path;
    root_.freed = request_.freed;
    struct stat info;
    if (lstat(request_.path.c_str(), &info) != 0) {
      if (errno == ENOENT || errno == ENOTDIR) return answer(true);
      root_.failed = true;
      return answer(false);
    }
    if (request_.skippedFolders.count(info.st_ino) != 0) return answer(false);
    if (S_ISLNK(info.st_mode)) {
      root_.failed = true;
      return answer(false);
    }
    device_ = info.st_dev;
    if (!S_ISDIR(info.st_mode)) return measureFile();

    Frame top;
    top.path = request_.path;
    while (top.path.size() > 1 && top.path.back() == '/') top.path.pop_back();
    top.fd = open(request_.path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (top.fd < 0) {
      if (isGone(errno)) return answer(true);
      root_.failed = true;
      return answer(false);
    }
    root_.bytes += static_cast<uint64_t>(info.st_blocks) * 512;
    if (!enter(std::move(top), info.st_ino)) return nil;
    while (!frames_.empty()) step();
    return answer(false);
  }

 private:
  void eachScope(const Frame& frame, void (*apply)(Scope&)) {
    apply(root_);
    if (frame.child != nullptr) apply(*frame.child);
    if (frame.named != nullptr) apply(*frame.named);
  }

  /** The folder itself could not be read: nothing for its own scope, one more unread for those above. */
  void markFailed(const Frame& frame) {
    if (frames_.empty()) {
      root_.failed = true;
      return;
    }
    root_.unreadable += 1;
    if (frame.child != nullptr) {
      if (frame.ownsChild) frame.child->failed = true;
      else frame.child->unreadable += 1;
    }
    if (frame.named != nullptr) {
      if (frame.ownsNamed) frame.named->failed = true;
      else frame.named->unreadable += 1;
    }
  }

  /** Reads the folder and queues the ones inside. Takes over the descriptor. */
  bool enter(Frame frame, uint64_t fileId) {
    size_t read = 0;
    size_t failed = 0;
    int stopped = 0;
    attrlist wanted = {};
    wanted.bitmapcount = ATTR_BIT_MAP_COUNT;
    wanted.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_ERROR |
                        ATTR_CMN_OBJTYPE | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
    wanted.dirattr = ATTR_DIR_MOUNTSTATUS | ATTR_DIR_ALLOCSIZE;
    wanted.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE;
    wanted.forkattr = ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID | ATTR_CMNEXT_CLONE_REFCNT;
    for (;;) {
      const int count = getattrlistbulk(frame.fd, &wanted, buffer_, sizeof(buffer_),
                                        FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED);
      if (count < 0) {
        if (errno == EINTR) continue;
        stopped = errno;
        break;
      }
      if (count == 0) break;
      const char* record = buffer_;
      for (int index = 0; index < count; index += 1) {
        uint32_t length;
        memcpy(&length, record, sizeof(length));
        Entry entry;
        int error = 0;
        if (parseEntry(record, entry, error)) {
          read += 1;
          add(frame, fileId, entry);
        } else if (!isGone(error)) {
          failed += 1;
        }
        record += length;
      }
      report();
    }
    const bool unsupported = stopped == ENOTSUP || stopped == EINVAL || stopped == ENOSYS;
    if (unsupported && frames_.empty()) {
      close(frame.fd);
      return false;
    }
    if (stopped != 0 && !isGone(stopped)) failed += 1;
    if (failed > 0) {
      if (read == 0) markFailed(frame);
      else eachScope(frame, [](Scope& scope) { scope.unreadable += 1; });
    }
    frames_.push_back(std::move(frame));
    return true;
  }

  void add(Frame& frame, uint64_t parentId, Entry& entry) {
    if (entry.type != VDIR) {
      if (!request_.skippedFiles.empty() &&
          request_.skippedFiles.count({parentId, entry.name}) != 0) {
        return;
      }
      if (entry.type != VLNK) seen_ += 1;
      root_.addFile(entry);
      if (frame.child != nullptr) frame.child->addFile(entry);
      if (frame.named != nullptr) frame.named->addFile(entry);
      return;
    }
    if (request_.skippedFolders.count(entry.fileId) != 0) return;
    if (entry.mountStatus & DIR_MNTSTATUS_MNTPOINT) return;
    // A folder still in iCloud holds nothing here, and listing it would download it.
    if (entry.flags & SF_DATALESS) return;
    frame.folders.push_back({std::move(entry.name), entry.fileId});
  }

  void step() {
    Frame& parent = frames_.back();
    if (parent.next == parent.folders.size()) {
      if (parent.ownsChild) parent.child->finish();
      if (parent.ownsNamed) parent.named->finish();
      close(parent.fd);
      frames_.pop_back();
      return;
    }
    const Folder folder = std::move(parent.folders[parent.next]);
    parent.next += 1;

    Frame frame;
    frame.fd = openat(parent.fd, folder.name.c_str(),
                      O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    const int openError = frame.fd < 0 ? errno : 0;
    if (openError != 0 && isGone(openError)) return;
    struct stat info = {};
    if (frame.fd >= 0) {
      if (fstat(frame.fd, &info) != 0 || info.st_dev != device_) {
        close(frame.fd);
        return;
      }
    }

    frame.path = parent.path == "/" ? "/" + folder.name : parent.path + "/" + folder.name;
    frame.child = parent.child;
    frame.named = parent.named;
    if (request_.children && frames_.size() == 1) {
      frame.child = newScope(children_, frame.path);
      frame.ownsChild = true;
    }
    if (frame.named == nullptr && request_.folderNames.count(folder.name) != 0) {
      frame.named = newScope(folders_, frame.path);
      frame.ownsNamed = true;
    }
    if (frame.fd < 0) {
      markFailed(frame);
      return;
    }
    const uint64_t own = static_cast<uint64_t>(info.st_blocks) * 512;
    root_.bytes += own;
    if (frame.child != nullptr) frame.child->bytes += own;
    if (frame.named != nullptr) frame.named->bytes += own;
    enter(std::move(frame), folder.fileId);
  }

  Scope* newScope(std::vector<std::unique_ptr<Scope>>& list, const std::string& path) {
    list.push_back(std::make_unique<Scope>());
    list.back()->path = path;
    list.back()->freed = request_.freed;
    return list.back().get();
  }

  /** A request can name a single file, such as a database. */
  NSDictionary* measureFile() {
    attrlist wanted = {};
    wanted.bitmapcount = ATTR_BIT_MAP_COUNT;
    wanted.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_OBJTYPE | ATTR_CMN_FLAGS |
                        ATTR_CMN_FILEID;
    wanted.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE;
    wanted.forkattr = ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID | ATTR_CMNEXT_CLONE_REFCNT;
    if (getattrlist(request_.path.c_str(), &wanted, buffer_, sizeof(buffer_),
                    FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED) != 0) {
      if (isGone(errno)) return answer(true);
      return nil;
    }
    Entry entry;
    int error = 0;
    if (!parseEntry(buffer_, entry, error)) return nil;
    seen_ += 1;
    root_.addFile(entry);
    return answer(false);
  }

  void report() {
    const auto now = Clock::now();
    if (now - reported_ < kProgressInterval) return;
    reported_ = now;
    @autoreleasepool {
      writeLine(@{@"type" : @"progress", @"id" : @(request_.id), @"files" : @(seen_)});
    }
  }

  static NSDictionary* describe(const Scope& scope) {
    return @{
      @"path" : text(scope.path),
      @"bytes" : scope.failed ? (id)[NSNull null] : (id)@(scope.bytes),
      @"files" : @(scope.failed ? 0 : scope.files),
      @"unreadable" : @(scope.unreadable),
      @"exact" : @YES,
    };
  }

  static NSArray* describe(const std::vector<std::unique_ptr<Scope>>& scopes) {
    NSMutableArray* list = [NSMutableArray arrayWithCapacity:scopes.size()];
    for (const auto& scope : scopes) [list addObject:describe(*scope)];
    return list;
  }

  NSDictionary* answer(bool missing) {
    NSMutableDictionary* measured = [describe(root_) mutableCopy];
    measured[@"missing"] = @(missing);
    measured[@"children"] = missing ? @[] : describe(children_);
    measured[@"folders"] = missing ? @[] : describe(folders_);
    return measured;
  }

  const Request& request_;
  Scope root_;
  std::vector<std::unique_ptr<Scope>> children_;
  std::vector<std::unique_ptr<Scope>> folders_;
  std::vector<Frame> frames_;
  dev_t device_ = 0;
  uint64_t seen_ = 0;
  Clock::time_point reported_ = Clock::now();
  alignas(8) char buffer_[kBufferBytes];
};

std::string utf8(id value) {
  return [value isKindOfClass:[NSString class]] ? std::string([value UTF8String] ?: "") : "";
}

bool parseRequest(const std::string& line, Request& request) {
  NSData* data = [NSData dataWithBytes:line.data() length:line.size()];
  NSDictionary* message = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![message isKindOfClass:[NSDictionary class]]) return false;
  if (![message[@"id"] isKindOfClass:[NSNumber class]]) return false;
  request.id = [message[@"id"] longLongValue];
  request.path = utf8(message[@"path"]);
  if (request.path.empty() || request.path[0] != '/') return false;
  const std::string count = utf8(message[@"count"]);
  if (count != "freed" && count != "allocated") return false;
  request.freed = count == "freed";
  request.children = [message[@"children"] isEqual:@YES];
  if ([message[@"folderNames"] isKindOfClass:[NSArray class]]) {
    for (id name in message[@"folderNames"]) request.folderNames.insert(utf8(name));
  }
  struct stat root;
  if ([message[@"skip"] isKindOfClass:[NSArray class]] && lstat(request.path.c_str(), &root) == 0) {
    for (id value in message[@"skip"]) {
      std::string path = utf8(value);
      while (path.size() > 1 && path.back() == '/') path.pop_back();
      struct stat info;
      if (path.empty() || lstat(path.c_str(), &info) != 0) continue;
      // File IDs repeat across volumes, and the walk stays on this one.
      if (info.st_dev != root.st_dev) continue;
      if (S_ISDIR(info.st_mode)) {
        request.skippedFolders.insert(info.st_ino);
        continue;
      }
      const size_t slash = path.rfind('/');
      if (slash == std::string::npos) continue;
      struct stat parent;
      if (stat(slash == 0 ? "/" : path.substr(0, slash).c_str(), &parent) != 0) continue;
      request.skippedFiles.insert({parent.st_ino, path.substr(slash + 1)});
    }
  }
  return true;
}

std::mutex queueLock;
std::condition_variable queueFilled;
std::deque<std::string> queue;

void readRequests() {
  char* line = nullptr;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&line, &capacity, stdin)) > 0) {
    {
      std::lock_guard<std::mutex> guard(queueLock);
      queue.emplace_back(line, static_cast<size_t>(length));
    }
    queueFilled.notify_one();
  }
  // The server is gone. A walk under way has nobody to report to.
  _exit(0);
}

void lowerPriority() {
  setpriority(PRIO_PROCESS, 0, 10);
  setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS, IOPOL_UTILITY);
  setiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, IOPOL_SCOPE_PROCESS,
                 IOPOL_MATERIALIZE_DATALESS_FILES_OFF);
  setiopolicy_np(IOPOL_TYPE_VFS_TRIGGER_RESOLVE, IOPOL_SCOPE_PROCESS,
                 IOPOL_VFS_TRIGGER_RESOLVE_OFF);
  // The walk holds one descriptor for each level it is deep.
  struct rlimit limit;
  if (getrlimit(RLIMIT_NOFILE, &limit) == 0 && limit.rlim_cur < kOpenFiles) {
    limit.rlim_cur = std::min(kOpenFiles, limit.rlim_max);
    setrlimit(RLIMIT_NOFILE, &limit);
  }
}

}  // namespace

int main() {
  lowerPriority();
  @autoreleasepool {
    writeLine(@{@"type" : @"ready"});
  }
  std::thread(readRequests).detach();
  for (;;) {
    std::string line;
    {
      std::unique_lock<std::mutex> guard(queueLock);
      queueFilled.wait(guard, [] { return !queue.empty(); });
      line = std::move(queue.front());
      queue.pop_front();
    }
    @autoreleasepool {
      Request request;
      if (!parseRequest(line, request)) {
        writeLine(@{@"type" : @"failed", @"id" : @(request.id)});
        continue;
      }
      auto walk = std::make_unique<Walk>(request);
      NSDictionary* measured = walk->run();
      if (measured == nil) {
        writeLine(@{@"type" : @"failed", @"id" : @(request.id)});
      } else {
        writeLine(@{@"type" : @"measured", @"id" : @(request.id), @"measured" : measured});
      }
    }
  }
}
