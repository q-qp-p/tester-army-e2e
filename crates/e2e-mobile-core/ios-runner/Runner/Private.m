#import "Private.h"

#import "Pending.h"

#import <dlfcn.h>
#import <objc/message.h>

const NSInteger E2EFailureDelivered = 2;
const NSInteger E2EFailureMissing = 3;

@interface XCPointerEventPath : NSObject
- (instancetype)initForTouchAtPoint:(CGPoint)point offset:(double)offset;
- (instancetype)initForTextInput;
- (void)moveToPoint:(CGPoint)point atOffset:(double)offset;
- (void)liftUpAtOffset:(double)offset;
- (void)typeText:(NSString *)text atOffset:(double)offset typingSpeed:(NSUInteger)speed shouldRedact:(BOOL)redact;
- (void)typeKey:(NSString *)key modifiers:(NSUInteger)modifiers atOffset:(double)offset;
@end

@interface XCSynthesizedEventRecord : NSObject
- (instancetype)initWithName:(NSString *)name;
- (instancetype)initWithName:(NSString *)name interfaceOrientation:(NSInteger)orientation;
- (void)addPointerEventPath:(XCPointerEventPath *)path;
- (double)maximumOffset;
@end

@interface NSObject (E2E)
+ (id)deviceEventWithPage:(uint32_t)page usage:(uint32_t)usage duration:(double)duration;
- (BOOL)performDeviceEvent:(id)event error:(NSError **)error;
+ (id)elementWithProcessIdentifier:(pid_t)pid;
+ (id)axAttributesForElementSnapshotKeyPaths:(NSArray *)keyPaths isMacOS:(BOOL)mac;
- (id)accessibilityInterface;
- (id)eventSynthesizer;
- (id)synthesizeEvent:(id)record completion:(void (^)(BOOL sent, NSError *_Nullable error))completion;
- (void)notifyOnNextOccurrenceOfUserTestingEvent:(NSString *)event handler:(dispatch_block_t)handler;
- (NSDictionary *)defaultParameters;
- (id)requestSnapshotForElement:(id)element attributes:(NSArray *)attributes parameters:(NSDictionary *)parameters error:(NSError **)error;
- (id)accessibilityElement;
- (NSArray *)activeForegroundApplications;
- (BOOL)hasKeyboardFocus;
- (uint64_t)traits;
- (instancetype)initWithUniformTypeIdentifier:(NSString *)type compressionQuality:(double)quality;
- (id)screenshotWithEncoding:(id)encoding options:(NSUInteger)options;
- (id)internalImage;
- (NSData *)data;
@end

static BOOL Has(Class class, NSArray<NSString *> *selectors) {
  for (NSString *name in selectors) {
    SEL selector = NSSelectorFromString(name);
    if (![class instancesRespondToSelector:selector] && ![class respondsToSelector:selector]) return NO;
  }
  return class != nil;
}

@implementation E2EPrivate

+ (NSSet<NSString *> *)capabilities {
  Class path = NSClassFromString(@"XCPointerEventPath"), record = NSClassFromString(@"XCSynthesizedEventRecord"), node = NSClassFromString(@"XCElementSnapshot");
  id client = Has(XCUIDevice.class, @[@"accessibilityInterface"]) ? [XCUIDevice.sharedDevice accessibilityInterface] : nil;
  id synthesizer = Has(XCUIDevice.class, @[@"eventSynthesizer"]) ? [XCUIDevice.sharedDevice eventSynthesizer] : nil;
  BOOL events = Has(record, @[@"initWithName:", @"initWithName:interfaceOrientation:", @"addPointerEventPath:", @"maximumOffset"]) && [synthesizer respondsToSelector:@selector(synthesizeEvent:completion:)];
  NSMutableSet *found = [NSMutableSet set];
  if (events && Has(path, @[@"initForTouchAtPoint:offset:", @"moveToPoint:atOffset:", @"liftUpAtOffset:"]) && Has(XCUIApplication.class, @[@"interfaceOrientation"])) [found addObject:@"touch"];
  if (events && Has(path, @[@"initForTextInput", @"typeText:atOffset:typingSpeed:shouldRedact:", @"typeKey:modifiers:atOffset:"])) [found addObject:@"text"];
  if (Has(NSClassFromString(@"XCDeviceEvent"), @[@"deviceEventWithPage:usage:duration:"]) && Has(XCUIDevice.class, @[@"performDeviceEvent:error:"])) [found addObject:@"key"];
  if ([client respondsToSelector:@selector(requestSnapshotForElement:attributes:parameters:error:)] && [client respondsToSelector:@selector(defaultParameters)]
      && Has(node, @[@"axAttributesForElementSnapshotKeyPaths:isMacOS:"]) && Has(NSClassFromString(@"XCAccessibilityElement"), @[@"elementWithProcessIdentifier:"])
      && Has(XCUIApplication.class, @[@"processID"])) [found addObject:@"snapshot"];
  if (Has(XCUIScreen.class, @[@"screenshotWithEncoding:options:"]) && Has(NSClassFromString(@"XCTImageEncoding"), @[@"initWithUniformTypeIdentifier:compressionQuality:"])
      && Has(XCUIScreenshot.class, @[@"internalImage"])) [found addObject:@"screenshot"];
  if ([client respondsToSelector:@selector(activeForegroundApplications)] && Has(XCUIApplication.class, @[@"bundleID", @"processID"])) [found addObject:@"foreground"];
  return found;
}

+ (BOOL)catching:(NS_NOESCAPE dispatch_block_t)block error:(NSError **)error {
  NSError *raised = Raised(block);
  if (raised && error) *error = raised;
  return raised == nil;
}

/// Runs a private call that sends nothing itself, so an exception means only that this Xcode changed it.
static BOOL Reach(NS_NOESCAPE dispatch_block_t block, NSError **error) {
  NSError *raised = Raised(block);
  if (!raised) return YES;
  if (error) *error = Failed(E2EFailureMissing, raised.localizedDescription);
  return NO;
}

/// Sends an event. testmanagerd replies only once it has torn its virtual digitizer down, some 200 ms after the lift,
/// while the app itself reports `confirmation` a frame or two after it. With a confirmation this returns on whichever
/// comes first, and the reply is joined before the next event.
static BOOL Send(XCSynthesizedEventRecord *record, NSString *_Nullable confirmation, NSError **error) {
  __block double length = 0;
  if (!Reach(^{ length = [record maximumOffset]; }, error) || !Join(30, error)) return NO;
  void (^confirm)(dispatch_block_t) = ^(dispatch_block_t done) {
    [[XCUIDevice.sharedDevice accessibilityInterface] notifyOnNextOccurrenceOfUserTestingEvent:confirmation handler:done];
  };
  return Play(length + 10, confirmation ? confirm : nil, ^(E2EReply reply) {
    [[XCUIDevice.sharedDevice eventSynthesizer] synthesizeEvent:record completion:reply];
  }, error);
}

+ (BOOL)touch:(const E2EStroke *)strokes count:(NSInteger)count confirm:(BOOL)confirm error:(NSError **)error {
  __block XCSynthesizedEventRecord *record = nil;
  if (!Reach(^{
    record = [[NSClassFromString(@"XCSynthesizedEventRecord") alloc] initWithName:@"e2e touch" interfaceOrientation:UIInterfaceOrientationPortrait];
    for (NSInteger i = 0; i < count; i++) {
      E2EStroke stroke = strokes[i];
      XCPointerEventPath *path = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTouchAtPoint:stroke.from offset:stroke.start];
      if (stroke.move > 0) {
        if (stroke.hold > 0) [path moveToPoint:stroke.from atOffset:stroke.start + stroke.hold];
        // testmanagerd walks from one point to the next in steps of 1/60 s, and rounds how many a stretch takes. A stretch
        // of one step can take none, and the last moves are lost in the lift. One of a few whole steps can lose one, and the
        // finger is then fast enough for iOS to throw a list further with every swipe. These take some four and a half. A
        // short move takes shorter ones: with two alone, a list that is pulled down does not refresh.
        NSInteger stretches = MAX((NSInteger)(stroke.move * 14), MIN(MAX((NSInteger)(stroke.move * 28), 2), 4));
        for (NSInteger stretch = 1; stretch <= stretches; stretch++) {
          double part = (double)stretch / stretches;
          CGPoint at = CGPointMake(stroke.from.x + (stroke.to.x - stroke.from.x) * part, stroke.from.y + (stroke.to.y - stroke.from.y) * part);
          [path moveToPoint:at atOffset:stroke.start + stroke.hold + stroke.move * part];
        }
      }
      [path liftUpAtOffset:stroke.start + stroke.lift];
      [record addPointerEventPath:path];
    }
  }, error)) return NO;
  return Send(record, confirm ? @"TouchEventsCompleted" : nil, error);
}

static BOOL SendText(void (NS_NOESCAPE ^write)(XCPointerEventPath *), NSError **error) {
  __block XCSynthesizedEventRecord *record = nil;
  if (!Reach(^{
    XCPointerEventPath *path = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTextInput];
    write(path);
    record = [[NSClassFromString(@"XCSynthesizedEventRecord") alloc] initWithName:@"e2e text"];
    [record addPointerEventPath:path];
  }, error)) return NO;
  return Send(record, nil, error);
}

+ (BOOL)type:(NSString *)text rate:(NSUInteger)rate error:(NSError **)error {
  return SendText(^(XCPointerEventPath *path) { [path typeText:text atOffset:0 typingSpeed:rate shouldRedact:YES]; }, error);
}

+ (BOOL)pressKey:(NSString *)key error:(NSError **)error {
  return SendText(^(XCPointerEventPath *path) { [path typeKey:key modifiers:0 atOffset:0]; }, error);
}

#if TARGET_OS_SIMULATOR
+ (void)detachHardwareKeyboard {
  void (*attach)(BOOL, uint8_t) = dlsym(RTLD_DEFAULT, "GSEventSetHardwareKeyboardAttached");
  if (attach) attach(NO, 0);
}
#endif

+ (BOOL)toggleKeyboard:(NSError **)error {
  // Keyboard Layout, on the consumer page of the HID usage tables.
  __block id event = nil;
  if (!Reach(^{ event = [NSClassFromString(@"XCDeviceEvent") deviceEventWithPage:0x0C usage:0x1AE duration:0.05]; }, error) || !Join(30, error)) return NO;
  __block BOOL sent = NO;
  __block NSError *refused = nil;
  NSError *raised = Raised(^{
    NSError *inner = nil;
    sent = [(id)XCUIDevice.sharedDevice performDeviceEvent:event error:&inner];
    refused = inner;
  });
  if (sent) return YES;
  if (error) *error = raised ?: Failed(E2EFailureDelivered, refused.localizedDescription ?: @"testmanagerd gave no reason");
  return NO;
}

+ (nullable id<XCUIElementSnapshot>)snapshot:(pid_t)pid maxDepth:(NSInteger)maxDepth maxChildren:(NSInteger)maxChildren error:(NSError **)error {
  // Never ask for `children`: XPC cannot decode that reply and drops it, and the call then hangs for a minute. The tree
  // comes without asking.
  static NSArray *attributes;
  __block id root = nil;
  __block NSError *failure = nil;
  if (!Reach(^{
    if (!attributes) {
      NSArray *keyPaths = @[@"elementType", @"identifier", @"label", @"value", @"placeholderValue", @"frame", @"enabled", @"selected", @"hasKeyboardFocus", @"traits"];
      id found = [NSClassFromString(@"XCElementSnapshot") axAttributesForElementSnapshotKeyPaths:keyPaths isMacOS:NO];
      attributes = [found isKindOfClass:NSSet.class] ? [found allObjects] : found;
    }
    id client = [XCUIDevice.sharedDevice accessibilityInterface];
    NSMutableDictionary *parameters = [NSMutableDictionary dictionaryWithDictionary:[client defaultParameters] ?: @{}];
    parameters[@"maxDepth"] = @(maxDepth);
    if (maxChildren > 0) parameters[@"maxChildren"] = @(maxChildren);
    NSError *inner = nil;
    id result = [client requestSnapshotForElement:[NSClassFromString(@"XCAccessibilityElement") elementWithProcessIdentifier:pid] attributes:attributes parameters:parameters error:&inner];
    failure = inner;
    root = [result valueForKey:@"_rootElementSnapshot"];
  }, error)) return nil;
  if (!root && error) *error = failure ?: Failed(1, @"the accessibility snapshot came back empty");
  return root;
}

+ (NSInteger)flagsOf:(id<XCUIElementSnapshot>)node {
  id object = node;
  NSInteger flags = 0;
  if ([object respondsToSelector:@selector(hasKeyboardFocus)] && [object hasKeyboardFocus]) flags |= 1;
  if ([object respondsToSelector:@selector(traits)] && ([object traits] & UIAccessibilityTraitHeader)) flags |= 2;
  return flags;
}

+ (nullable NSValue *)visiblePointOf:(id<XCUIElementSnapshot>)node before:(NSDate *)deadline timedOut:(BOOL *)timedOut {
  if (timedOut) *timedOut = NO;
  __block NSValue *point = nil;
  Reach(^{
    id object = node;
    if (![object respondsToSelector:@selector(accessibilityElement)]) return;
    id element = [object accessibilityElement];
    if (!element) return;
    NSTimeInterval remaining = deadline.timeIntervalSinceNow;
    if (remaining <= 0) {
      if (timedOut) *timedOut = YES;
      return;
    }
    Class sessionClass = NSClassFromString(@"XCTRunnerDaemonSession");
    SEL shared = NSSelectorFromString(@"sharedSession");
    SEL fetch = NSSelectorFromString(@"fetchAttributes:forElement:reply:");
    if (![sessionClass respondsToSelector:shared]) return;
    id session = ((id (*)(id, SEL))objc_msgSend)(sessionClass, shared);
    if (![session respondsToSelector:fetch]) return;
    NSString *key = @"XC_kAXXCAttributeVisiblePoint";
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block id value = nil;
    ((void (*)(id, SEL, id, id, void (^)(id, NSError *)))objc_msgSend)(session, fetch, @[key], element, ^(id reply, NSError *err) {
      (void)err;
      if ([reply isKindOfClass:NSDictionary.class]) value = reply[key];
      dispatch_semaphore_signal(done);
    });
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(remaining * NSEC_PER_SEC))) != 0) {
      if (timedOut) *timedOut = YES;
      return;
    }
    if ([value isKindOfClass:NSValue.class]) {
      point = value;
    } else if ([value isKindOfClass:NSDictionary.class]) {
      CGPoint decoded = CGPointZero;
      if (CGPointMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)value, &decoded)) {
        point = [NSValue valueWithCGPoint:decoded];
      }
    }
  }, nil);
  return point;
}

+ (NSArray<XCUIApplication *> *)foreground {
  __block NSArray *found = nil;
  Reach(^{ found = [[XCUIDevice.sharedDevice accessibilityInterface] activeForegroundApplications]; }, nil);
  return found ?: @[];
}

+ (nullable NSData *)screenshot:(NSString *)type quality:(double)quality error:(NSError **)error {
  __block NSData *data = nil;
  if (!Reach(^{
    id encoding = [[NSClassFromString(@"XCTImageEncoding") alloc] initWithUniformTypeIdentifier:type compressionQuality:quality];
    data = [[[(id)XCUIScreen.mainScreen screenshotWithEncoding:encoding options:0] internalImage] data];
  }, error)) return nil;
  if (!data && error) *error = Failed(1, @"the screen could not be captured");
  return data;
}

@end
