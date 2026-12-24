// Reports which macOS privacy permissions the current process tree has, as one JSON object, and
// which program macOS attributes it to. Every call here only reads a status, so nothing prompts.
// clang -fobjc-arc -o probe probe.m -framework Foundation -framework ApplicationServices
//   -framework AVFoundation -framework Speech -framework EventKit -framework Contacts -framework Photos

#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <Contacts/Contacts.h>
#import <EventKit/EventKit.h>
#import <Foundation/Foundation.h>
#import <Photos/Photos.h>
#import <Speech/Speech.h>
#import <arpa/inet.h>
#import <dirent.h>
#import <fcntl.h>
#import <libproc.h>
#import <poll.h>
#import <sys/mount.h>
#import <sys/socket.h>

extern pid_t responsibility_get_pid_responsible_for_pid(pid_t pid);

static NSString *granted(BOOL value) { return value ? @"granted" : @"denied"; }

// AVFoundation, EventKit, Contacts, Photos and Speech order denied, restricted and allowed differently.
static NSString *named(NSInteger status, NSInteger denied, NSInteger allowed) {
  if (status == 0) return @"not asked";
  if (status == allowed) return @"granted";
  return status == denied ? @"denied" : [NSString stringWithFormat:@"limited (%ld)", (long)status];
}

static NSString *readable(const char *path) {
  DIR *directory = opendir(path);
  if (directory == NULL) return errno == EPERM || errno == EACCES ? @"denied" : @"missing";
  closedir(directory);
  return @"granted";
}

static NSString *automation(const char *bundle) {
  NSAppleEventDescriptor *target = [NSAppleEventDescriptor
      descriptorWithBundleIdentifier:[NSString stringWithUTF8String:bundle]];
  OSStatus status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false);
  if (status == noErr) return @"granted";
  if (status == errAEEventNotPermitted) return @"denied";
  if (status == errAEEventWouldRequireUserConsent) return @"not asked";
  return status == procNotFound ? @"not running" : [NSString stringWithFormat:@"error %d", (int)status];
}

// macOS drops a blocked program's local traffic as "no route to host".
static NSString *localNetwork(const char *address, int port) {
  struct sockaddr_in peer = {.sin_family = AF_INET, .sin_port = htons(port)};
  if (inet_pton(AF_INET, address, &peer.sin_addr) != 1) return @"bad address";
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  fcntl(fd, F_SETFL, O_NONBLOCK);
  int error = connect(fd, (struct sockaddr *)&peer, sizeof peer) == 0 ? 0 : errno;
  if (error == EINPROGRESS) {
    struct pollfd wait = {.fd = fd, .events = POLLOUT};
    socklen_t size = sizeof error;
    if (poll(&wait, 1, 3000) <= 0) error = ETIMEDOUT;
    else getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size);
  }
  close(fd);
  if (error == 0 || error == ECONNREFUSED) return @"granted";
  return error == EHOSTUNREACH ? @"denied" : [NSString stringWithFormat:@"no answer (%d)", error];
}

int main(int argc, char **argv) {
  @autoreleasepool {
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    char path[PROC_PIDPATHINFO_MAXSIZE] = "";
    proc_pidpath(responsibility_get_pid_responsible_for_pid(getpid()), path, sizeof path);
    NSString *program = [NSString stringWithUTF8String:path];
    NSRange app = [program rangeOfString:@".app/Contents/MacOS/" options:NSBackwardsSearch];
    NSBundle *bundle = app.location == NSNotFound
        ? nil
        : [NSBundle bundleWithPath:[program substringToIndex:app.location + 4]];

    int database = open("/Library/Application Support/com.apple.TCC/TCC.db", O_RDONLY);
    BOOL fullDisk = database >= 0;
    if (fullDisk) close(database);
    result[@"Full Disk Access"] = granted(fullDisk);
    result[@"Accessibility"] = granted(AXIsProcessTrusted());
    result[@"Screen Recording"] = granted(CGPreflightScreenCaptureAccess());
    result[@"Input Monitoring"] = granted(CGPreflightListenEventAccess());
    result[@"Microphone"] = named([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio], 2, 3);
    result[@"Camera"] = named([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo], 2, 3);
    result[@"Speech Recognition"] = named([SFSpeechRecognizer authorizationStatus], 1, 3);
    result[@"Calendars"] = named([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent], 2, 3);
    result[@"Reminders"] = named([EKEventStore authorizationStatusForEntityType:EKEntityTypeReminder], 2, 3);
    result[@"Contacts"] = named([CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts], 2, 3);
    result[@"Photos"] = named([PHPhotoLibrary authorizationStatusForAccessLevel:PHAccessLevelReadWrite], 2, 3);
    result[@"Automation: System Events"] = automation("com.apple.systemevents");
    result[@"Automation: Finder"] = automation("com.apple.finder");

    // Opening these can prompt, except with Full Disk Access, which includes them.
    if (fullDisk) {
      for (NSString *folder in @[ @"Desktop", @"Documents", @"Downloads" ]) {
        result[[@"Folder: " stringByAppendingString:folder]] =
            readable([NSHomeDirectory() stringByAppendingPathComponent:folder].fileSystemRepresentation);
      }
      struct statfs *mounts;
      int count = getmntinfo(&mounts, MNT_NOWAIT);
      for (int index = 0; index < count; index++) {
        if (strncmp(mounts[index].f_mntonname, "/Volumes/", 9) != 0) continue;
        NSString *kind = mounts[index].f_flags & MNT_LOCAL ? @"Volume: " : @"Network volume: ";
        result[[kind stringByAppendingFormat:@"%s", mounts[index].f_mntonname + 9]] =
            readable(mounts[index].f_mntonname);
      }
    }
    if (argc == 3) result[@"Local Network"] = localNetwork(argv[1], atoi(argv[2]));

    NSDictionary *output = @{
      @"program" : program,
      @"identifier" : bundle.bundleIdentifier ?: program,
      @"permissions" : result,
    };
    NSData *json = [NSJSONSerialization dataWithJSONObject:output
                                                   options:NSJSONWritingPrettyPrinted | NSJSONWritingSortedKeys
                                                     error:nil];
    fwrite(json.bytes, 1, json.length, stdout);
    putchar('\n');
  }
  return 0;
}
