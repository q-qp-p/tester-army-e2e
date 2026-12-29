import type { ComponentType } from "react";

import AccessibilityStates from "./Examples/AccessibilityStates";
import AnimationLoops from "./Examples/AnimationLoops";
import ApplePay from "./Examples/ApplePay";
import ApplePayBillingAddress from "./Examples/ApplePayBillingAddress";
import AppLifecycle from "./Examples/AppLifecycle";
import AsyncStates from "./Examples/AsyncStates";
import BottomSheets from "./Examples/BottomSheets";
import BottomTabs from "./Examples/BottomTabs";
import BrokenAccessibility from "./Examples/BrokenAccessibility";
import BusyApp from "./Examples/BusyApp";
import ChoiceControls from "./Examples/ChoiceControls";
import CodeEntry from "./Examples/CodeEntry";
import ControlInventory from "./Examples/ControlInventory";
import DebouncedSearch from "./Examples/DebouncedSearch";
import DragAndDrop from "./Examples/DragAndDrop";
import DrawerAndTabs from "./Examples/DrawerAndTabs";
import ErrorRecovery from "./Examples/ErrorRecovery";
import FlattenedForm from "./Examples/FlattenedForm";
import FlattenedLogin from "./Examples/FlattenedLogin";
import GestureHandler from "./Examples/GestureHandler";
import Gestures from "./Examples/Gestures";
import HitTesting from "./Examples/HitTesting";
import HorizontalScrollers from "./Examples/HorizontalScrollers";
import HugeVirtualizedList from "./Examples/HugeVirtualizedList";
import InfiniteScrollList from "./Examples/InfiniteScrollList";
import KeyboardControllerLab from "./Examples/KeyboardControllerLab";
import KeyboardTraps from "./Examples/KeyboardTraps";
import LateOverlay from "./Examples/LateOverlay";
import LeavingTheApp from "./Examples/LeavingTheApp";
import ListEdges from "./Examples/ListEdges";
import LoginForm from "./Examples/LoginForm";
import ModalFlow from "./Examples/ModalFlow";
import MovingTargets from "./Examples/MovingTargets";
import NativePickers from "./Examples/NativePickers";
import { NativeCompose, NativeSwiftUI, NativeUIKit, NativeViews } from "./Examples/NativeScreens";
import NeverSettles from "./Examples/NeverSettles";
import PermissionPrompt from "./Examples/PermissionPrompt";
import PhotoPicker from "./Examples/PhotoPicker";
import ProductCatalog from "./Examples/ProductCatalog";
import RecycledLists from "./Examples/RecycledLists";
import SequentialOnboarding from "./Examples/SequentialOnboarding";
import StackPresentations from "./Examples/StackPresentations";
import StackTransitions from "./Examples/StackTransitions";
import StickyChrome from "./Examples/StickyChrome";
import StripePaymentSheet from "./Examples/StripePaymentSheet";
import SystemMenus from "./Examples/SystemMenus";
import TapAfterScroll from "./Examples/TapAfterScroll";
import TapTiming from "./Examples/TapTiming";
import TextInputs from "./Examples/TextInputs";
import VisibilityEdges from "./Examples/VisibilityEdges";
import VisionOnly from "./Examples/VisionOnly";
import WebViewAccessibility from "./Examples/WebViewAccessibility";

type Example = {
  component: ComponentType;
  name: string;
  description: string;
  platform?: "ios" | "android";
  screenOptions?: { headerShown?: boolean };
};

export const examples: Example[] = [
  {
    component: LoginForm,
    name: "Login Form",
    description: "Fill credentials, handle validation errors, reach the logged-in state.",
  },
  {
    component: InfiniteScrollList,
    name: "Infinite Scroll List",
    description: "Scroll a paginated list until a target item deep in the list is found.",
  },
  {
    component: ModalFlow,
    name: "Modal Flow",
    description: "Open a modal, confirm a native alert, and land on the success state.",
  },
  {
    component: BottomTabs,
    name: "Bottom Tabs",
    description: "Navigate between tabs and complete an action on the last tab.",
    screenOptions: { headerShown: false },
  },
  {
    component: TextInputs,
    name: "Text Input Variations",
    description: "Fill secure, multiline, and numeric inputs to unlock the submit button.",
  },
  {
    component: BrokenAccessibility,
    name: "Broken Accessibility",
    description:
      "Whole screen merged into one a11y node (accessible=true) — snapshot is useless, vision required.",
  },
  {
    component: VisionOnly,
    name: "Vision Only",
    description:
      "A11y tree fully hidden like a canvas-rendered (Flutter-style) app — pure pixel-driven flow.",
  },
  {
    component: Gestures,
    name: "Gestures",
    description: "Long-press, swipe left, and double-tap targets in sequence.",
  },
  {
    component: AsyncStates,
    name: "Async States",
    description: "Wait out a loading screen, pull to refresh, and catch a transient toast.",
  },
  {
    component: DebouncedSearch,
    name: "Debounced Search",
    description: "Type into a debounced search field, wait for async results, select the target.",
  },
  {
    component: HugeVirtualizedList,
    name: "Huge Virtualized List",
    description:
      "600 preloaded virtualized rows — the target sits ~28,000px down and off-screen rows never enter the a11y tree, so the agent must size long scroll jumps from the scroll extent.",
  },
  {
    component: FlattenedForm,
    name: "Flattened Registration Form",
    description:
      "Multi-field registration form merged into one a11y node (accessible=true) — fields must be focused from vision and typed into via focused typing.",
  },
  {
    component: FlattenedLogin,
    name: "Flattened Login",
    description:
      "Login form merged into one a11y node (accessible=true) - credentials must be filled from vision via focused fill, success visible only in pixels.",
  },
  {
    component: StickyChrome,
    name: "Sticky Chrome Target",
    description:
      "Accept button ~3 screens down in a non-virtualized scroll (present as an off-screen ref) under a sticky footer — tapping it must scroll it clear of the footer.",
  },
  {
    component: WebViewAccessibility,
    name: "WebView Accessibility",
    description:
      "Read a coupon code inside a WebView, fill the web form, accept the terms, and apply it.",
  },
  {
    component: PermissionPrompt,
    name: "Permission Prompt",
    description:
      "Trigger the microphone permission request and handle the OS dialog to reach the granted state.",
  },
  {
    component: PhotoPicker,
    name: "Photo Picker",
    description:
      "Open the system photo picker (outside the app a11y tree), select the seeded receipt photo, land back with it attached.",
  },
  {
    component: ProductCatalog,
    name: "Product Catalog",
    description:
      "Disambiguate near-identical cards, drill into Trail Mix 500 g, set quantity 2, add to cart, review it.",
  },
  {
    component: ErrorRecovery,
    name: "Error Recovery",
    description:
      "Recover from a failed load via retry, then delete a draft through a destructive-confirm modal.",
  },
  {
    component: ChoiceControls,
    name: "Choice Controls",
    description:
      "Select the exact size, toppings, and switch combination, dismiss the keyboard, place the order.",
  },
  {
    component: StripePaymentSheet,
    name: "Stripe PaymentSheet",
    description:
      "Complete Stripe's SDK-provided test-mode PaymentSheet while native focus, keyboard, and field refs shift.",
  },
  {
    component: SequentialOnboarding,
    name: "Sequential Onboarding",
    description:
      "Multi-step signup wizard where each step auto-focuses a field, so the keyboard covers the Continue button (and the second name field) from the moment the screen opens — occluded taps land on keyboard keys and corrupt the values, and the success screen echoes them exactly.",
  },
  {
    component: ApplePay,
    name: "Apple Pay",
    description:
      "Start an Apple Pay payment and authorize it inside the out-of-process PassKit sheet.",
    platform: "ios",
  },
  {
    component: ApplePayBillingAddress,
    name: "Apple Pay Billing Address",
    description:
      "PassKit requires a billing address before authorizing — fill the in-sheet address form from vision, then pay.",
    platform: "ios",
  },
  {
    component: StackTransitions,
    name: "Stack Transitions",
    description:
      "Push a step and act at once: tap a Continue button that sits where the previous step had one, with or without a header.",
  },
  {
    component: ControlInventory,
    name: "Control Inventory",
    description:
      "The deterministic contract surface: plain controls with every state exposed, one exercise per runner verb. Not a hard surface.",
  },
  {
    component: TapAfterScroll,
    name: "Tap After Scroll",
    description:
      "A long list for the deterministic suite: a fixed header shows the last pressed row and the press count. Not a hard surface.",
  },
  {
    component: LateOverlay,
    name: "Late Overlay",
    description:
      "An alert, a save-password sheet, and a banner that each arrive after the tap that caused them: act on the screen without touching what lands on top.",
  },
  {
    component: HitTesting,
    name: "Hit Testing",
    description:
      "Targets that sit under, inside, or beside something else: a transparent modal, a button in a pressable card, links inside text, a menu that overflows its parent.",
  },
  {
    component: NeverSettles,
    name: "Never Settles",
    description:
      "A screen that animates and re-renders forever: tap, type, and read without waiting for it to go quiet.",
  },
  {
    component: BusyApp,
    name: "Busy App",
    description:
      "The JavaScript thread blocks, a submit hangs, a result takes seconds, a burst of updates runs: every tap still counts exactly once.",
  },
  {
    component: MovingTargets,
    name: "Moving Targets",
    description:
      "Controls that move or change right after the screen is read: a list pushed down, a button swapped in place, a wizard step that remounts its button.",
  },
  {
    component: HorizontalScrollers,
    name: "Horizontal Scrollers",
    description:
      "A carousel inside a page, a carousel inside a pager, swipeable tabs, and an inverted chat list: scroll the right container and tap the far item.",
  },
  {
    component: ListEdges,
    name: "List Edges",
    description:
      "Rows at the edges of a list: under a sticky section header, cut off by the list edge, behind a bottom bar, peeking in, on a page that barely scrolls.",
  },
  {
    component: DragAndDrop,
    name: "Drag And Drop",
    description:
      "Drag a chip into a drop zone, reorder rows by their handles, move a slider thumb, and swipe a row open to delete it.",
  },
  {
    component: TapTiming,
    name: "Tap Timing",
    description:
      "Pads that time every touch: a real double tap, short and long holds, ten taps in a row, a control that acts on press-in.",
  },
  {
    component: VisibilityEdges,
    name: "Visibility Edges",
    description:
      "Boxes that are clipped, covered, transparent, empty, or off screen: say which are visible and tap only what can be reached.",
  },
  {
    component: CodeEntry,
    name: "Code Entry",
    description:
      "One-time codes with auto-advance and auto-submit, an in-app PIN pad, a field with no system keyboard, a phone formatter, and text in several scripts.",
  },
  {
    component: KeyboardTraps,
    name: "Keyboard Traps",
    description:
      "Places the soft keyboard gets in the way: an autofocused pushed screen, a first tap the keyboard eats, a multiline field with no Done key, Enter chains, a chat composer.",
  },
  {
    component: AccessibilityStates,
    name: "Accessibility States",
    description:
      "Expanded, selected, disabled, busy, mixed, adjustable, labelled, and live controls: read each state and name as assistive technology does.",
  },
  {
    component: AppLifecycle,
    name: "App Lifecycle",
    description:
      "Relaunch, send the app home and bring it back, and open deep links warm and cold: saved state survives and in-memory state behaves as it should.",
  },
  {
    component: NativeSwiftUI,
    name: "Native SwiftUI",
    description:
      "A screen drawn in SwiftUI with its own navigation stack: forms, pickers, sheets, menus, and lists the way a native iOS app ships them.",
    platform: "ios",
  },
  {
    component: NativeUIKit,
    name: "Native UIKit",
    description:
      "A screen drawn in UIKit: table and collection views, action sheets, picker wheels, and bar buttons the way an older iOS app ships them.",
    platform: "ios",
  },
  {
    component: NativeCompose,
    name: "Native Compose",
    description:
      "A separate activity drawn in Jetpack Compose: Material fields, menus, dialogs, sheets, and lazy lists the way a native Android app ships them.",
    platform: "android",
  },
  {
    component: NativeViews,
    name: "Native Views",
    description:
      "A separate activity drawn with Android views: a recycler list, spinners, dialogs, and popup menus the way an older Android app ships them.",
    platform: "android",
  },
  {
    component: GestureHandler,
    name: "Gesture Handler",
    description:
      "Controls that take touches on the native side: gesture buttons in a gesture scroll view, a card dragged on the UI thread, rows that swipe open, a long press, a double tap, and a list that animates its layout.",
  },
  {
    component: BottomSheets,
    name: "Bottom Sheet",
    description:
      "Sheets that slide over the screen: one resting over a list, a modal with a backdrop, a list and a text field inside a sheet, and a sheet opened from another.",
  },
  {
    component: RecycledLists,
    name: "Recycled Lists",
    description:
      "Lists that reuse their cell views as they scroll: a feed of 2,000 rows with like toggles, sticky section headers, a carousel inside every row, and a three column grid.",
  },
  {
    component: KeyboardControllerLab,
    name: "Keyboard Controller",
    description:
      "Screens that move with the keyboard: a ten field form that scrolls itself clear of it, a toolbar with previous, next, and done above it, and a composer that rides it.",
  },
  {
    component: AnimationLoops,
    name: "Animation Loops",
    description:
      "Things that never stop moving: gliding buttons, a banner that pushes rows up and down, a carousel on a timer, a list that re-sorts, a cover that comes and goes: press what you mean while it moves.",
  },
  {
    component: NativePickers,
    name: "Native Pickers",
    description:
      "Pickers the system draws: date and time in a calendar, a wheel, a popover, or a dialog, a select with eight options, a slider, segments, and a switch.",
  },
  {
    component: StackPresentations,
    name: "Stack Presentations",
    description:
      "A native stack of its own: a form sheet with two detents, three kinds of modal, a list under a search bar and a large title, a form that guards its unsaved text, and a pushed screen left three ways.",
    screenOptions: { headerShown: false },
  },
  {
    component: DrawerAndTabs,
    name: "Drawer And Tabs",
    description:
      "A drawer over three screens: one that counts presses under it, eight top tabs that scroll, and four native bottom tabs with a badge and a list that scrolls back to its top.",
    screenOptions: { headerShown: false },
  },
  {
    component: SystemMenus,
    name: "System Menus",
    description:
      "Menus and dialogs the system draws: a menu of five actions opened by a press or a long press, an alert with three buttons, a prompt, an action sheet, the share sheet, and a page sheet.",
  },
  {
    component: LeavingTheApp,
    name: "Leaving The App",
    description:
      "Flows that put something else in front: a sign in session, an in-app browser, links to settings and a web page, a notification banner, and the clipboard.",
  },
];
