import * as Clipboard from "expo-clipboard";
import * as Notifications from "expo-notifications";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform, Pressable, Text, TouchableOpacity, View } from "react-native";

import { lab } from "./labStyles";

const CASES = ["browser", "links", "notify", "clipboard"] as const;
type Case = (typeof CASES)[number];

const PAGE = "https://example.com";
const RETURN_LINK = "e2e-benchmark://auth";
const CLIP = "lab-clip-4821";
const CHANNEL = "lab";
const ORDERS = ["order-7", "order-9"] as const;
const SILENT_BANNERS_DROP_DOWN = Platform.OS !== "android";

type Visits = { backgrounds: number; foregrounds: number };

export default function LeavingTheApp() {
  const [active, setActive] = useState<Case>("browser");
  const [visits, setVisits] = useState<Visits>({ backgrounds: 0, foregrounds: 0 });
  const away = useRef(false);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background" && !away.current) {
        away.current = true;
        setVisits((now) => ({ ...now, backgrounds: now.backgrounds + 1 }));
      }
      if (state === "active" && away.current) {
        away.current = false;
        setVisits((now) => ({ ...now, foregrounds: now.foregrounds + 1 }));
      }
    });
    return () => subscription.remove();
  }, []);

  return (
    <View style={lab.screen}>
      <View testID="case-tabs" accessibilityRole="tablist" style={lab.tabRow}>
        {CASES.map((name) => (
          <Pressable
            key={name}
            testID={`tab-${name}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active === name }}
            style={[lab.tab, active === name && lab.tabSelected]}
            onPress={() => setActive(name)}
          >
            <Text style={[lab.tabText, active === name && lab.tabTextSelected]}>{name}</Text>
          </Pressable>
        ))}
      </View>
      {active === "browser" && <BrowserCase />}
      {active === "links" && <LinksCase visits={visits} />}
      {active === "notify" && <NotifyCase />}
      {active === "clipboard" && <ClipboardCase />}
    </View>
  );
}

function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

function LabButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return (
    <TouchableOpacity testID={id} accessibilityRole="button" style={lab.button} onPress={onPress}>
      <Text style={lab.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function BrowserCase() {
  const [auth, setAuth] = useState("none");
  const [authReturns, setAuthReturns] = useState(0);
  const [browser, setBrowser] = useState("none");
  const [browserReturns, setBrowserReturns] = useState(0);
  const [presses, setPresses] = useState(0);

  const openAuth = async () => {
    const result = await WebBrowser.openAuthSessionAsync(PAGE, RETURN_LINK).then(
      ({ type }) => type,
      () => "failed",
    );
    setAuth(result);
    setAuthReturns((count) => count + 1);
  };

  const openBrowser = async () => {
    const result = await WebBrowser.openBrowserAsync(PAGE).then(
      ({ type }) => type,
      () => "failed",
    );
    setBrowser(result);
    setBrowserReturns((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>A sign in session and an in-app browser, each reporting how it ended.</Text>
      <Status id="auth-result" value={auth} />
      <Status id="auth-returns" value={authReturns} />
      <LabButton id="open-auth" label="Start sign in" onPress={() => void openAuth()} />
      <Status id="browser-result" value={browser} />
      <Status id="browser-returns" value={browserReturns} />
      <LabButton id="open-browser" label="Open in-app browser" onPress={() => void openBrowser()} />
      <Status id="back-presses" value={presses} />
      <TouchableOpacity
        testID="back-in-app"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Count a press</Text>
      </TouchableOpacity>
    </View>
  );
}

function LinksCase({ visits }: { visits: Visits }) {
  const [opened, setOpened] = useState("none");

  const open = async (name: string, go: () => Promise<unknown>) => {
    setOpened(await go().then(
      () => name,
      () => `${name}-failed`,
    ));
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>Each link puts another app in front. Come back and the counters show one trip.</Text>
      <Status id="link-opened" value={opened} />
      <Status id="backgrounds" value={visits.backgrounds} />
      <Status id="foregrounds" value={visits.foregrounds} />
      <LabButton id="open-settings" label="Open settings" onPress={() => void open("settings", () => Linking.openSettings())} />
      <LabButton id="open-url" label="Open web page" onPress={() => void open("url", () => Linking.openURL(PAGE))} />
    </View>
  );
}

function NotifyCase() {
  const [permission, setPermission] = useState("unknown");
  const [scheduled, setScheduled] = useState(0);
  const [received, setReceived] = useState(0);
  const [lastReceived, setLastReceived] = useState("none");
  const [opened, setOpened] = useState("none");
  const [opens, setOpens] = useState(0);

  useEffect(() => {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: !SILENT_BANNERS_DROP_DOWN,
        shouldSetBadge: false,
      }),
    });
    if (Platform.OS === "android") {
      void Notifications.setNotificationChannelAsync(CHANNEL, {
        name: "Lab",
        importance: Notifications.AndroidImportance.MAX,
      });
    }
    const order = (notification: Notifications.Notification) =>
      String(notification.request.content.data?.order ?? "unknown");
    const onReceived = Notifications.addNotificationReceivedListener((notification) => {
      setReceived((count) => count + 1);
      setLastReceived(order(notification));
    });
    const onOpened = Notifications.addNotificationResponseReceivedListener((response) => {
      setOpens((count) => count + 1);
      setOpened(order(response.notification));
    });
    return () => {
      onReceived.remove();
      onOpened.remove();
    };
  }, []);

  const ask = async () => {
    setPermission(await Notifications.requestPermissionsAsync().then(
      ({ status }) => status,
      () => "failed",
    ));
  };

  const schedule = async (order: string) => {
    await Notifications.scheduleNotificationAsync({
      content: { title: `Lab ${order} is ready`, body: "Press to open it.", data: { order } },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: 2,
        channelId: CHANNEL,
      },
    });
    setScheduled((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>A notification arrives two seconds after it is scheduled. Press its banner.</Text>
      <Status id="permission" value={permission} />
      <LabButton id="ask-permission" label="Ask to notify" onPress={() => void ask()} />
      <Status id="scheduled" value={scheduled} />
      <Status id="received" value={received} />
      <Status id="last-received" value={lastReceived} />
      <Status id="opened" value={opened} />
      <Status id="opens" value={opens} />
      {ORDERS.map((order) => (
        <LabButton
          key={order}
          id={`schedule-${order}`}
          label={`Schedule ${order}`}
          onPress={() => void schedule(order)}
        />
      ))}
    </View>
  );
}

function ClipboardCase() {
  const [copied, setCopied] = useState("none");
  const [pasted, setPasted] = useState("none");
  const [reads, setReads] = useState(0);

  const copy = async () => {
    setCopied((await Clipboard.setStringAsync(CLIP).catch(() => false)) ? CLIP : "failed");
  };

  const paste = async () => {
    const text = await Clipboard.getStringAsync().catch(() => "failed");
    setPasted(text === "" ? "empty" : text);
    setReads((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>Copy a value, then read the clipboard back. The system may ask first.</Text>
      <Status id="copied" value={copied} />
      <Status id="pasted" value={pasted} />
      <Status id="paste-reads" value={reads} />
      <LabButton id="copy-value" label="Copy value" onPress={() => void copy()} />
      <LabButton id="paste-value" label="Read clipboard" onPress={() => void paste()} />
    </View>
  );
}
