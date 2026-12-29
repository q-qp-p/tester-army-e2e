package dev.e2e.android;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Process;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/**
 * Serves one driver over one socket, one request at a time, and ends when the driver goes away.
 *
 * A request is its length, an id, an operation, and the operation's arguments. A reply is its length, the id, a status,
 * whether input went out, and the answer or a message. `src/android/protocol.rs` is the other side.
 */
final class Core {
  private static final int HELLO = 1, TREE = 2, TOUCH = 3, DRAG = 4, HOVER = 5, KEY = 6, TYPE = 7, FOCUS = 8, SET_TEXT = 9, PASTE = 10;
  private static final int SHOT = 11, SETTLE = 12, CLIP_GET = 13, CLIP_SET = 14, LOCK_STATE = 15, LOCALE_GET = 16, LOCALE_SET = 17;
  private static final int FOREGROUND = 18, APP = 19, APPS = 20, PERMISSIONS = 21, KEYBOARD = 22, NEWEST_APP = 23, BIND = 24, HAS_CRASHED = 25;

  private static final int MOST_REQUEST_BYTES = 16 << 20;
  /** The driver connects right after it reads that the server is ready. */
  private static final long CONNECT_MS = 10_000;

  private final Host host;
  private final Screen screen;
  private final Input input;
  private final Tree tree;
  private final Device device;
  private volatile boolean connected;

  Core(UiAutomation ui, Host host) {
    this.host = host;
    AccessibilityServiceInfo info = ui.getServiceInfo();
    info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
        | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
    ui.setServiceInfo(info);
    screen = new Screen(ui);
    Nodes nodes = new Nodes(ui);
    input = new Input(ui, screen, nodes);
    tree = new Tree(ui, screen, nodes);
    device = new Device(host, tree);
    input.clipboard = device;
  }

  void serve(LocalServerSocket server, Runnable abandoned) throws IOException {
    Thread watchdog = new Thread(() -> {
      try {
        Thread.sleep(CONNECT_MS);
      } catch (InterruptedException ended) {
        return;
      }
      if (!connected) abandoned.run();
    }, "e2e-watchdog");
    watchdog.setDaemon(true);
    watchdog.start();
    while (true) {
      try (LocalSocket socket = server.accept()) {
        // Any app can reach an abstract socket. The driver comes through adbd, which runs as the shell or as root.
        int uid = socket.getPeerCredentials().getUid();
        if (uid != Process.SHELL_UID && uid != Process.ROOT_UID) continue;
        connected = true;
        server.close();
        converse(new DataInputStream(new BufferedInputStream(socket.getInputStream(), 1 << 16)), socket.getOutputStream());
        return;
      }
    }
  }

  private void converse(DataInputStream in, OutputStream out) throws IOException {
    while (true) {
      byte[] body;
      try {
        int length = in.readInt();
        if (length < 5 || length > MOST_REQUEST_BYTES) throw new IOException("a request of " + length + " bytes");
        body = new byte[length];
        in.readFully(body);
      } catch (EOFException gone) {
        return;
      }
      DataInputStream request = new DataInputStream(new ByteArrayInputStream(body));
      int id = request.readInt();
      int operation = request.readUnsignedByte();
      input.sent = false;
      int status = 0;
      byte[] answer;
      try {
        Writer reply = new Writer();
        byte[] raw = handle(operation, request, reply);
        answer = raw == null ? reply.done() : raw;
      } catch (Throwable thrown) {
        Throwable cause = thrown instanceof InvocationTargetException && thrown.getCause() != null ? thrown.getCause() : thrown;
        status = cause instanceof Refusal ? ((Refusal) cause).status : Refusal.FAILED;
        answer = (cause instanceof Refusal ? cause.getMessage() : String.valueOf(cause)).getBytes(StandardCharsets.UTF_8);
      }
      byte[] header = ByteBuffer.allocate(10).putInt(answer.length + 6).putInt(id).put((byte) status).put((byte) (input.sent ? 1 : 0)).array();
      if (answer.length < 1 << 16) {
        byte[] frame = new byte[header.length + answer.length];
        System.arraycopy(header, 0, frame, 0, header.length);
        System.arraycopy(answer, 0, frame, header.length, answer.length);
        out.write(frame);
      } else {
        out.write(header);
        out.write(answer);
      }
      out.flush();
      // After the first answer, so starting to watch the screen delays no one who waits for a tree.
      if (operation == TREE) screen.watch();
    }
  }

  /** Writes the answer to `reply`, or returns it when it is one run of bytes. */
  private byte[] handle(int operation, DataInputStream in, Writer reply) throws Exception {
    switch (operation) {
      case HELLO:
        device.hello(reply, host.name());
        return null;
      case TREE:
        tree.write(reply, in.readInt(), in.readInt(), in.readBoolean());
        return null;
      case TOUCH:
        input.touch(in.readFloat(), in.readFloat(), in.readInt(), in.readInt(), in.readInt());
        return null;
      case DRAG:
        input.drag(in.readFloat(), in.readFloat(), in.readFloat(), in.readFloat(), in.readInt(), in.readInt(), in.readInt(), in.readBoolean());
        return null;
      case HOVER:
        input.hover(in.readFloat(), in.readFloat());
        return null;
      case KEY:
        input.key(in.readInt(), in.readInt(), in.readInt());
        return null;
      case TYPE:
        input.type(in.readInt(), text(in));
        return null;
      case FOCUS:
        input.focus(in.readFloat(), in.readFloat(), in.readInt(), in.readBoolean(), text(in));
        return null;
      case BIND:
        input.bind(in.readInt(), in.readFloat(), in.readFloat(), in.readBoolean());
        return null;
      case SET_TEXT:
        input.setText(in.readBoolean(), text(in));
        return null;
      case PASTE:
        input.paste(in.readInt(), text(in));
        return null;
      case SHOT:
        return screen.shot(in.readBoolean(), in.readInt());
      case SETTLE:
        screen.settle(reply, in.readInt(), in.readInt(), in.readInt(), in.readBoolean());
        return null;
      case CLIP_GET:
        reply.text(device.clipboardText());
        return null;
      case CLIP_SET:
        device.setClipboard(text(in));
        return null;
      case LOCK_STATE:
        device.lockState(reply);
        return null;
      case LOCALE_GET:
        reply.text(device.locale());
        return null;
      case LOCALE_SET:
        device.setLocale(text(in));
        return null;
      case FOREGROUND:
        device.foreground(reply);
        return null;
      case APP:
        device.app(reply, text(in));
        return null;
      case APPS:
        device.apps(reply);
        return null;
      case PERMISSIONS:
        device.permissions(reply, text(in));
        return null;
      case KEYBOARD:
        reply.flag(tree.keyboardShown());
        return null;
      case NEWEST_APP:
        reply.text(device.newestApp());
        return null;
      case HAS_CRASHED:
        reply.flag(device.hasCrashed(text(in)));
        return null;
      default:
        throw new Refusal(Refusal.FAILED, "the server does not know operation " + operation);
    }
  }

  private static String text(DataInputStream in) throws IOException {
    byte[] bytes = new byte[in.available()];
    in.readFully(bytes);
    return new String(bytes, StandardCharsets.UTF_8);
  }
}
