package dev.e2e.android;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.TextUtils;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.lang.reflect.Method;
import java.util.HashSet;
import java.util.Objects;
import java.util.Set;

/** Touches, keys, and text. */
final class Input {
  private static final int ASYNC = 0, WAIT_FOR_FINISH = 2;
  /** What keys may go to besides whatever has the focus: the app of the field that is filled, or that field alone. */
  private static final int FILLED_APP = 1, HANDED_FIELD = 2;
  /** One move per frame of a 120 Hz screen. */
  private static final int MOVE_MS = 8;
  /**
   * A finger makes its way in this many moves at least, and takes longer when this process was held up. A list only takes the
   * touch over at the first one, so one that jumps to the end scrolls nothing.
   */
  private static final int LEAST_MOVES = 4;
  /** A field restarts its input connection when its text is replaced, and loses keys that arrive before that is done. */
  private static final long AFTER_EDIT_MS = 50;
  private static final long PASTE_MS = 500;
  private static final long REFUSES_MS = 1000;

  private final UiAutomation ui;
  private final Screen screen;
  private final Nodes nodes;
  Device clipboard;
  /** Input went out during the current request. */
  boolean sent;
  private long editedAt = -AFTER_EDIT_MS;
  private Object manager;
  private Method inject;
  private boolean direct = true;
  /** The one field a secret may go into: the one the last secret fill gave the focus, or found it in. */
  private AccessibilityNodeInfo handed;
  /** The app of the field that the last fill gave the focus, or found it in. */
  private CharSequence filled;

  Input(UiAutomation ui, Screen screen, Nodes nodes) {
    this.ui = ui;
    this.screen = screen;
    this.nodes = nodes;
  }

  void touch(float x, float y, int count, int interval, int hold) throws Exception {
    for (int i = 0; i < count; i++) {
      if (i > 0) SystemClock.sleep(interval);
      long down = SystemClock.uptimeMillis();
      try {
        finger(down, MotionEvent.ACTION_DOWN, x, y);
        if (hold > 0) SystemClock.sleep(hold);
        finger(down, MotionEvent.ACTION_UP, x, y);
      } catch (Exception failed) {
        letGo(down, x, y);
        throw failed;
      }
    }
  }

  /** Takes a finger off the screen whose gesture failed. An app that was busy gets it after the touch it did not answer. */
  private void letGo(long down, float x, float y) {
    try {
      point(down, MotionEvent.ACTION_CANCEL, x, y, InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER, ASYNC);
    } catch (Exception gone) {
      // The gesture's own failure says more.
    }
  }

  /**
   * Holds, moves in step with the clock as far as `LEAST_MOVES` lets it, rests, and lifts. A finger that slows down leaves a
   * list where it was dragged.
   */
  void drag(float x1, float y1, float x2, float y2, int hold, int duration, int rest, boolean slows) throws Exception {
    long down = SystemClock.uptimeMillis();
    try {
      move(down, x1, y1, x2, y2, hold, duration, rest, slows);
    } catch (Exception failed) {
      letGo(down, x2, y2);
      throw failed;
    }
  }

  private void move(long down, float x1, float y1, float x2, float y2, int hold, int duration, int rest, boolean slows) throws Exception {
    finger(down, MotionEvent.ACTION_DOWN, x1, y1);
    if (hold > 0) SystemClock.sleep(hold);
    long start = SystemClock.uptimeMillis(), gone = 0, most = Math.max(MOVE_MS, duration / LEAST_MOVES);
    for (long next = MOVE_MS; next < duration; next += MOVE_MS) {
      long early = start + next - SystemClock.uptimeMillis();
      if (early > 0) SystemClock.sleep(early);
      start = Math.max(start, SystemClock.uptimeMillis() - gone - most);
      gone = SystemClock.uptimeMillis() - start;
      float share = Math.min(1f, (float) gone / duration);
      float way = slows ? slowed(share) : share;
      finger(down, MotionEvent.ACTION_MOVE, x1 + (x2 - x1) * way, y1 + (y2 - y1) * way);
      if (share == 1f) break;
    }
    long early = start + duration - SystemClock.uptimeMillis();
    if (early > 0) SystemClock.sleep(early);
    finger(down, MotionEvent.ACTION_MOVE, x2, y2);
    // An app guesses where a finger goes on to, until the finger is seen to rest.
    for (long lift = SystemClock.uptimeMillis() + rest; SystemClock.uptimeMillis() < lift; ) {
      SystemClock.sleep(Math.min(MOVE_MS, rest));
      finger(down, MotionEvent.ACTION_MOVE, x2, y2);
    }
    finger(down, MotionEvent.ACTION_UP, x2, y2);
  }

  /** How far along a finger is that keeps one speed for the first half of the time and then slows down to a stop. */
  private static float slowed(float share) {
    float left = 1 - share;
    return share <= 0.5f ? share * 4 / 3 : 1 - left * left * 4 / 3;
  }

  void hover(float x, float y) throws Exception {
    long now = SystemClock.uptimeMillis();
    // Android tells each window itself that the pointer entered or left it, and refuses a second enter.
    point(now, MotionEvent.ACTION_HOVER_MOVE, x, y, InputDevice.SOURCE_MOUSE, MotionEvent.TOOL_TYPE_MOUSE, WAIT_FOR_FINISH);
  }

  private void finger(long down, int action, float x, float y) throws Exception {
    int mode = action == MotionEvent.ACTION_MOVE ? ASYNC : WAIT_FOR_FINISH;
    point(down, action, x, y, InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER, mode);
  }

  private void point(long down, int action, float x, float y, int source, int tool, int mode) throws Exception {
    MotionEvent.PointerProperties pointer = new MotionEvent.PointerProperties();
    pointer.id = 0;
    pointer.toolType = tool;
    MotionEvent.PointerCoords at = new MotionEvent.PointerCoords();
    at.x = x;
    at.y = y;
    at.pressure = action == MotionEvent.ACTION_UP ? 0 : 1;
    at.size = 1;
    MotionEvent event = MotionEvent.obtain(
        down, SystemClock.uptimeMillis(), action, 1, new MotionEvent.PointerProperties[] {pointer}, new MotionEvent.PointerCoords[] {at},
        0, 0, 1, 1, 0, 0, source, 0);
    try {
      send(event, mode, "touch");
    } finally {
      event.recycle();
    }
  }

  void key(int code, int meta, int goal) throws Exception {
    afterEdit();
    if (goal == FILLED_APP) requireFilledApp();
    long down = SystemClock.uptimeMillis();
    for (int action : new int[] {KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
      KeyEvent event = new KeyEvent(
          down, SystemClock.uptimeMillis(), action, code, 0, meta, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, KeyEvent.FLAG_FROM_SYSTEM, InputDevice.SOURCE_KEYBOARD);
      sendKey(event, WAIT_FOR_FINISH);
    }
  }

  /** A secret's keys each wait for the one before, since any of them can make the app move the focus on. */
  void type(int goal, String text) throws Exception {
    KeyEvent[] events = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(text.toCharArray());
    if (events == null) throw new Refusal(Refusal.UNSPELLABLE, "the text has characters that no key types");
    afterEdit();
    if (goal == FILLED_APP) requireFilledApp();
    boolean sensitive = goal == HANDED_FIELD;
    Set<Integer> held = new HashSet<>();
    int next = 0;
    try {
      for (; next < events.length; next++) {
        KeyEvent event = events[next];
        boolean press = event.getAction() == KeyEvent.ACTION_DOWN;
        if (sensitive && press) requireHanded(field());
        if (!press) held.remove(event.getKeyCode());
        sendKey(KeyEvent.changeTimeRepeat(event, SystemClock.uptimeMillis(), 0), sensitive || next == events.length - 1 ? WAIT_FOR_FINISH : ASYNC);
        if (press) held.add(event.getKeyCode());
      }
    } finally {
      // A Shift whose character did not go out would stay down.
      for (; next < events.length && !held.isEmpty(); next++) {
        boolean lifts = events[next].getAction() == KeyEvent.ACTION_UP && held.remove(events[next].getKeyCode());
        if (lifts) inject(KeyEvent.changeTimeRepeat(events[next], SystemClock.uptimeMillis(), 0), ASYNC);
      }
    }
  }

  /** Sends a key, and releases one whose press failed, which would repeat for as long as it stays down. */
  private void sendKey(KeyEvent event, int mode) throws Exception {
    try {
      send(event, mode, "key");
    } catch (Exception failed) {
      if (event.getAction() == KeyEvent.ACTION_DOWN) inject(KeyEvent.changeAction(event, KeyEvent.ACTION_UP), ASYNC);
      throw failed;
    }
  }

  private void send(InputEvent event, int mode, String what) throws Exception {
    boolean taken;
    try {
      taken = inject(event, mode);
    } finally {
      screen.stirred();
    }
    // An app that is busy for longer than Android waits has the event all the same, and handles it later.
    if (taken || mode == WAIT_FOR_FINISH) sent = true;
    if (!taken) throw new Refusal(Refusal.FAILED, mode == WAIT_FOR_FINISH ? "the app did not take the " + what + " in time" : "Android refused the " + what);
  }

  /** UiAutomation's own injection waits for two frames around each event, so it is only the way out when the direct one is gone. */
  private boolean inject(InputEvent event, int mode) {
    if (direct) {
      try {
        if (inject == null) {
          Class<?> type = Class.forName("android.hardware.input." + (Build.VERSION.SDK_INT >= 34 ? "InputManagerGlobal" : "InputManager"));
          manager = type.getMethod("getInstance").invoke(null);
          inject = type.getMethod("injectInputEvent", InputEvent.class, int.class);
        }
        return (Boolean) inject.invoke(manager, event, mode);
      } catch (ReflectiveOperationException | RuntimeException missing) {
        direct = false;
      }
    }
    return ui.injectInputEvent(event, mode == WAIT_FOR_FINISH);
  }

  private void afterEdit() {
    long left = editedAt + AFTER_EDIT_MS - SystemClock.uptimeMillis();
    if (left > 0) SystemClock.sleep(left);
  }

  /**
   * Taps the point unless the field there has the focus already, and returns once a field has it. For a secret that is the
   * field at the point and no other, and it is remembered. `aimed` is the app that the point was found in, and empty when
   * that is not known. A field of another app that came to the front has nothing to do with the tap, but a search bar that is
   * no field itself may open the search of another app.
   */
  void focus(float x, float y, int timeout, boolean sensitive, String aimed) throws Exception {
    handed = null;
    AccessibilityNodeInfo before = field();
    if (before != null && covers(before, x, y)) {
      requireOf(aimed, before);
      hand(before, sensitive);
      return;
    }
    AccessibilityNodeInfo wanted = null;
    for (AccessibilityNodeInfo field : nodes.fields()) if (field.isVisibleToUser() && covers(field, x, y)) wanted = field;
    if (wanted != null) requireOf(aimed, wanted);
    else if (!aimed.isEmpty() && !isUp(aimed)) throw elsewhere();
    boolean mayOpenApp = wanted == null && !sensitive;
    CharSequence app = aimed;
    if (aimed.isEmpty() && !mayOpenApp) {
      AccessibilityNodeInfo tapped = wanted == null ? ui.getRootInActiveWindow() : wanted;
      app = tapped == null ? null : tapped.getPackageName();
    }
    touch(x, y, 1, 0, 0);
    long deadline = SystemClock.uptimeMillis() + timeout;
    while (true) {
      AccessibilityNodeInfo now = field();
      boolean isOfApp = now != null && (mayOpenApp || app == null || TextUtils.equals(app, now.getPackageName()));
      if (isOfApp && (covers(now, x, y) || now.equals(wanted) || !sensitive && !now.equals(before) && !isThere(wanted))) {
        hand(now, sensitive);
        return;
      }
      if (SystemClock.uptimeMillis() >= deadline) throw new Refusal(Refusal.NO_FIELD, "a tap there gave no text field the focus");
      SystemClock.sleep(MOVE_MS);
    }
  }

  /** Takes the field that has the focus as it is, without a tap, if it is the one that was read as `view` and is at the point. */
  void bind(int view, float x, float y, boolean sensitive) throws Exception {
    handed = null;
    AccessibilityNodeInfo field = field();
    if (field == null || field.hashCode() != view || !covers(field, x, y)) throw new Refusal(Refusal.NO_FIELD, "the focus is not in that field");
    hand(field, sensitive);
  }

  private void hand(AccessibilityNodeInfo field, boolean sensitive) {
    handed = sensitive ? field : null;
    filled = field.getPackageName();
  }

  private static void requireOf(String aimed, AccessibilityNodeInfo field) throws Refusal {
    if (!aimed.isEmpty() && !TextUtils.equals(aimed, field.getPackageName())) throw elsewhere();
  }

  private static Refusal elsewhere() {
    return new Refusal(Refusal.NO_FIELD, "another app came to the front");
  }

  /** Refuses keys for a fill once another app is in front. An app may take the focus away as soon as it has enough. */
  private void requireFilledApp() throws Exception {
    AccessibilityNodeInfo front = field();
    if (front == null) front = ui.getRootInActiveWindow();
    if (front != null && !TextUtils.equals(filled, front.getPackageName())) throw elsewhere();
  }

  /** Whether an app has a window on the screen. */
  private boolean isUp(String app) throws Exception {
    for (AccessibilityNodeInfo root : nodes.roots(nodes.windows())) if (root != null && TextUtils.equals(app, root.getPackageName())) return true;
    return false;
  }

  /**
   * Whether the field that was tapped is still up. As long as it is, a focus somewhere else is not its own: a web view that a
   * tap brings the focus back to has it in the field that had it last, also when the page ignores the tap.
   */
  private static boolean isThere(AccessibilityNodeInfo field) {
    return field != null && field.refresh() && field.isVisibleToUser();
  }

  /** Refuses a secret unless the field that has the focus is the one it was handed for. */
  private void requireHanded(AccessibilityNodeInfo field) throws Refusal {
    if (handed == null || !handed.equals(field)) throw new Refusal(Refusal.NO_FIELD, "the focus is not in the field this secret is for");
  }

  /** A field that can be set still refuses while its screen is only coming in, so it is asked again for a moment. */
  void setText(boolean sensitive, String text) throws Exception {
    Bundle arguments = new Bundle();
    arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
    long deadline = SystemClock.uptimeMillis() + REFUSES_MS;
    while (true) {
      AccessibilityNodeInfo field = field();
      if (field == null) throw new Refusal(Refusal.NO_FIELD, "no text field has the focus");
      if (sensitive) requireHanded(field);
      else if (!TextUtils.equals(filled, field.getPackageName())) throw elsewhere();
      boolean taken = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
      editedAt = SystemClock.uptimeMillis();
      screen.stirred();
      if (taken) break;
      boolean settable = field.getActionList().contains(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_TEXT);
      if (!settable || editedAt >= deadline) throw new Refusal(Refusal.TEXT_REFUSED, "the field did not take the text");
      SystemClock.sleep(MOVE_MS);
    }
    sent = true;
  }

  /** Pastes, waits for the field to take it, and puts the clipboard back. */
  void paste(int goal, String text) throws Exception {
    AccessibilityNodeInfo field = field();
    CharSequence before = field == null ? null : field.getText();
    android.content.ClipData held = clipboard.clip();
    clipboard.setClipboard(text);
    try {
      key(KeyEvent.KEYCODE_PASTE, 0, goal);
      long deadline = SystemClock.uptimeMillis() + PASTE_MS;
      while (SystemClock.uptimeMillis() < deadline) {
        SystemClock.sleep(MOVE_MS);
        if (field != null && field.refresh() && !Objects.equals(String.valueOf(field.getText()), String.valueOf(before))) break;
      }
      editedAt = SystemClock.uptimeMillis();
    } finally {
      clipboard.setClip(held);
    }
  }

  /**
   * The field that has the focus, or null. A view that draws its own fields may name itself or the field that had the focus
   * before: Chrome never names a field, and Compose names the last one that was read while it had the focus. The fields
   * themselves know. Two that both claim the focus are no answer.
   */
  private AccessibilityNodeInfo field() throws Exception {
    Nodes.dropCache(ui);
    AccessibilityNodeInfo named = ui.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    Nodes.dropCache(ui);
    if (named != null && named.isEditable() && named.isFocused()) return named;
    AccessibilityNodeInfo focused = null;
    for (AccessibilityNodeInfo field : nodes.fields()) {
      if (!field.isFocused()) continue;
      if (focused != null) return null;
      focused = field;
    }
    return focused;
  }

  private static boolean covers(AccessibilityNodeInfo node, float x, float y) {
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    return bounds.contains((int) x, (int) y);
  }
}
