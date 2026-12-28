package dev.e2e.android;

import android.app.ActivityManager;
import android.app.KeyguardManager;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.PermissionInfo;
import android.content.pm.ResolveInfo;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.os.Build;
import android.os.LocaleList;
import android.os.PersistableBundle;
import android.os.PowerManager;
import java.util.List;

/** What the device is, runs, and holds outside the screen. */
final class Device {
  private static final String SHELL = "com.android.shell";
  /** Read by the system UI, which otherwise shows a panel for each copy. */
  private static final String NO_CLIPBOARD_PANEL = "com.android.systemui.SUPPRESS_CLIPBOARD_OVERLAY";

  private final Host host;
  private final Tree tree;

  Device(Host host, Tree tree) {
    this.host = host;
    this.tree = tree;
  }

  void hello(Writer reply, String hosting) throws Exception {
    reply.number(Build.VERSION.SDK_INT).text(Build.VERSION.RELEASE).text(Build.MODEL);
    reply.text(property("ro.build.characteristics")).text(property("ro.boot.qemu.avd_name")).text(property("ro.product.locale")).text(hosting);
    display(reply);
  }

  private static String property(String name) throws ReflectiveOperationException {
    return (String) Class.forName("android.os.SystemProperties").getMethod("get", String.class).invoke(null, name);
  }

  /** The size as the user sees it, the density, and the rotation. */
  static void display(Writer reply) throws Exception {
    Object info = displayInfo();
    reply.number(field(info, "logicalWidth")).number(field(info, "logicalHeight")).number(field(info, "logicalDensityDpi")).number(field(info, "rotation"));
  }

  static Rect displayBounds() throws Exception {
    Object info = displayInfo();
    return new Rect(0, 0, field(info, "logicalWidth"), field(info, "logicalHeight"));
  }

  private static Object displayInfo() throws ReflectiveOperationException {
    Class<?> type = Class.forName("android.hardware.display.DisplayManagerGlobal");
    return type.getMethod("getDisplayInfo", int.class).invoke(type.getMethod("getInstance").invoke(null), 0);
  }

  private static int field(Object owner, String name) throws ReflectiveOperationException {
    return owner.getClass().getField(name).getInt(owner);
  }

  void lockState(Writer reply) throws Exception {
    Object manager = Screen.windowManager();
    boolean locked = (Boolean) Class.forName("android.view.IWindowManager").getMethod("isKeyguardLocked").invoke(manager);
    Context context = host.context();
    reply.flag(locked);
    reply.flag(((PowerManager) context.getSystemService(Context.POWER_SERVICE)).isInteractive());
    reply.flag(((KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE)).isDeviceSecure());
  }

  // Clipboard

  private ClipboardManager clipboard() throws Exception {
    return (ClipboardManager) host.context().getSystemService(Context.CLIPBOARD_SERVICE);
  }

  ClipData clip() throws Exception {
    return clipboard().getPrimaryClip();
  }

  String clipboardText() throws Exception {
    ClipData clip = clip();
    if (clip == null || clip.getItemCount() == 0) return "";
    CharSequence text = clip.getItemAt(0).coerceToText(host.context());
    return text == null ? "" : text.toString();
  }

  void setClipboard(String text) throws Exception {
    ClipData clip = ClipData.newPlainText("e2e", text);
    ClipDescription description = clip.getDescription();
    PersistableBundle extras = new PersistableBundle();
    extras.putBoolean(NO_CLIPBOARD_PANEL, true);
    description.setExtras(extras);
    clipboard().setPrimaryClip(clip);
  }

  void setClip(ClipData clip) throws Exception {
    if (clip == null) {
      clipboard().clearPrimaryClip();
      return;
    }
    PersistableBundle extras = clip.getDescription().getExtras() == null ? new PersistableBundle() : clip.getDescription().getExtras();
    extras.putBoolean(NO_CLIPBOARD_PANEL, true);
    clip.getDescription().setExtras(extras);
    clipboard().setPrimaryClip(clip);
  }

  // Locale

  private static Object activityManager() throws ReflectiveOperationException {
    return ActivityManager.class.getMethod("getService").invoke(null);
  }

  private static Configuration configuration() throws ReflectiveOperationException {
    return (Configuration) Class.forName("android.app.IActivityManager").getMethod("getConfiguration").invoke(activityManager());
  }

  /** Every language of the device, in order and between commas, as `setLocale` takes them. */
  String locale() throws ReflectiveOperationException {
    LocaleList locales = configuration().getLocales();
    return locales.isEmpty() ? null : locales.toLanguageTags();
  }

  void setLocale(String tags) throws ReflectiveOperationException {
    Configuration configuration = configuration();
    configuration.setLocales(LocaleList.forLanguageTags(tags));
    Configuration.class.getField("userSetLocale").setBoolean(configuration, true);
    Class<?> manager = Class.forName("android.app.IActivityManager");
    try {
      // The write is checked against the package that asks, so it names the shell's.
      manager.getMethod("updatePersistentConfigurationWithAttribution", Configuration.class, String.class, String.class)
          .invoke(activityManager(), configuration, SHELL, null);
    } catch (NoSuchMethodException older) {
      manager.getMethod("updatePersistentConfiguration", Configuration.class).invoke(activityManager(), configuration);
    }
  }

  // Apps

  /** The package in front or null, its name, its process, and whether it is the home screen. */
  void foreground(Writer reply) throws Exception {
    String front = frontPackage();
    PackageManager packages = host.context().getPackageManager();
    CharSequence label = null;
    int pid = 0;
    if (front != null) {
      try {
        label = packages.getApplicationLabel(packages.getApplicationInfo(front, 0));
      } catch (PackageManager.NameNotFoundException unnamed) {
        label = null;
      }
      Object running = Class.forName("android.app.IActivityManager").getMethod("getRunningAppProcesses").invoke(activityManager());
      for (Object process : (List<?>) running) {
        ActivityManager.RunningAppProcessInfo info = (ActivityManager.RunningAppProcessInfo) process;
        if (front.equals(info.processName)) pid = info.pid;
      }
    }
    ResolveInfo home = packages.resolveActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), PackageManager.MATCH_DEFAULT_ONLY);
    reply.text(front).text(label).number(pid).flag(front != null && home != null && front.equals(home.activityInfo.packageName));
  }

  private String frontPackage() {
    try {
      Object service = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null);
      Class<?> type = Class.forName("android.app.IActivityTaskManager");
      Object task = type.getMethod(Build.VERSION.SDK_INT >= 31 ? "getFocusedRootTaskInfo" : "getFocusedStackInfo").invoke(service);
      ComponentName top = task == null ? null : (ComponentName) task.getClass().getField("topActivity").get(task);
      if (top != null) return top.getPackageName();
    } catch (ReflectiveOperationException unknown) {
      // The active window says it too, only not while one app gives way to another.
    }
    return tree.activePackage();
  }

  /** Whether the app sits at its crash dialog. Its process stays until the dialog goes, and takes no intent. */
  boolean hasCrashed(String name) throws Exception {
    PackageInfo app = installed(name, 0);
    Object broken = Class.forName("android.app.IActivityManager").getMethod("getProcessesInErrorState").invoke(activityManager());
    if (broken == null) return false;
    for (Object process : (List<?>) broken) {
      ActivityManager.ProcessErrorStateInfo info = (ActivityManager.ProcessErrorStateInfo) process;
      // Apps that share a user id are told apart by the name of the process.
      boolean owns = app.sharedUserId == null || info.processName.equals(app.applicationInfo.processName) || info.processName.startsWith(name + ":");
      if (owns && info.uid == app.applicationInfo.uid && info.condition == ActivityManager.ProcessErrorStateInfo.CRASHED) return true;
    }
    return false;
  }

  private PackageInfo installed(String name, int flags) throws Exception {
    try {
      return host.context().getPackageManager().getPackageInfo(name, flags);
    } catch (PackageManager.NameNotFoundException missing) {
      throw new Refusal(Refusal.NOT_INSTALLED, name + " is not installed");
    }
  }

  void app(Writer reply, String name) throws Exception {
    write(reply, installed(name, 0));
  }

  void apps(Writer reply) throws Exception {
    List<PackageInfo> all = host.context().getPackageManager().getInstalledPackages(0);
    reply.number(all.size());
    for (PackageInfo info : all) write(reply, info);
  }

  private void write(Writer reply, PackageInfo info) throws Exception {
    ApplicationInfo app = info.applicationInfo;
    boolean system = app != null && (app.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
    reply.text(info.packageName).text(app == null ? null : host.context().getPackageManager().getApplicationLabel(app)).text(info.versionName).flag(system);
  }

  String newestApp() throws Exception {
    PackageInfo newest = null;
    for (PackageInfo info : host.context().getPackageManager().getInstalledPackages(0)) {
      if (newest == null || info.lastUpdateTime > newest.lastUpdateTime) newest = info;
    }
    return newest == null ? null : newest.packageName;
  }

  /** The permissions the app asks for that a user can grant. */
  void permissions(Writer reply, String name) throws Exception {
    PackageInfo info = installed(name, PackageManager.GET_PERMISSIONS);
    PackageManager packages = host.context().getPackageManager();
    java.util.ArrayList<String> runtime = new java.util.ArrayList<>();
    for (String permission : info.requestedPermissions == null ? new String[0] : info.requestedPermissions) {
      try {
        int level = packages.getPermissionInfo(permission, 0).protectionLevel & PermissionInfo.PROTECTION_MASK_BASE;
        if (level == PermissionInfo.PROTECTION_DANGEROUS) runtime.add(permission);
      } catch (PackageManager.NameNotFoundException unknown) {
        // One this Android does not have cannot be granted on it.
      }
    }
    reply.number(runtime.size());
    for (String permission : runtime) reply.text(permission);
  }
}
