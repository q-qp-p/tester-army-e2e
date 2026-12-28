// The private XCTest surface the runner uses, all of it in one place. Classes are looked up by name when the runner
// starts, so an Xcode that dropped one costs that fast path and nothing else: `Device` has a public equivalent of each.
#import <UIKit/UIKit.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

@interface XCUIApplication (E2E)
- (pid_t)processID;
- (NSString *)bundleID;
- (NSInteger)interfaceOrientation;
@end

/// The code of an error raised after the event went out, so the device may have acted on it.
extern const NSInteger E2EFailureDelivered;
/// The code of an error that says this Xcode has no such private call. Nothing was sent.
extern const NSInteger E2EFailureMissing;

/// A finger that goes down at `from`, moves off after `hold` seconds, reaches `to` in `move` more, and lifts at `lift`.
typedef struct {
  CGPoint from, to;
  double start, hold, move, lift;
} E2EStroke;

@interface E2EPrivate : NSObject

/// Which private paths this Xcode has: `touch`, `text`, `key`, `snapshot`, `screenshot`, `foreground`.
+ (NSSet<NSString *> *)capabilities;

/// Runs `block`; an Objective-C exception from XCTest becomes an error, marked delivered since the call was under way.
+ (BOOL)catching:(NS_NOESCAPE dispatch_block_t)block error:(NSError **)error NS_SWIFT_NAME(catching(_:));

/// Plays strokes one after another, with no wait for the app to go idle. With `confirm` it returns once the app has
/// handled the touch, and otherwise once testmanagerd has torn the event down.
+ (BOOL)touch:(const E2EStroke *)strokes count:(NSInteger)count confirm:(BOOL)confirm error:(NSError **)error;

/// Types into whatever has the focus, `rate` characters a second. A backspace erases.
+ (BOOL)type:(NSString *)text rate:(NSUInteger)rate error:(NSError **)error;

/// Presses a key that is no character, such as Tab.
+ (BOOL)pressKey:(NSString *)key error:(NSError **)error;

#if TARGET_OS_SIMULATOR
/// Unplugs the keyboard that a simulator starts with. With it, a software keyboard that was hidden stays so for good.
+ (void)detachHardwareKeyboard;
#endif

/// Hides the software keyboard, or shows it, as the key for it on a hardware keyboard does.
+ (BOOL)toggleKeyboard:(NSError **)error;

/// One accessibility snapshot. The nodes conform to XCUIElementSnapshot.
+ (nullable id<XCUIElementSnapshot>)snapshot:(pid_t)pid maxDepth:(NSInteger)maxDepth maxChildren:(NSInteger)maxChildren error:(NSError **)error;

/// What XCUIElementSnapshot leaves out: 1 has the keyboard focus, 2 is a heading.
+ (NSInteger)flagsOf:(id<XCUIElementSnapshot>)node;

/// The point UIKit's hit test finds the element visible at before `deadline`, when accessibility reports one.
/// Sets `timedOut` if the accessibility server did not reply in time.
+ (nullable NSValue *)visiblePointOf:(id<XCUIElementSnapshot>)node before:(NSDate *)deadline timedOut:(BOOL *)timedOut;

/// The apps in front, the topmost first. A system alert makes SpringBoard the one.
+ (NSArray<XCUIApplication *> *)foreground;

/// The screen as testmanagerd encodes it: `public.png` or `public.jpeg`. Its pixels are always portrait.
+ (nullable NSData *)screenshot:(NSString *)type quality:(double)quality error:(NSError **)error;

@end

NS_ASSUME_NONNULL_END
