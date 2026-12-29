import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Animated,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  useAnimatedValue,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["alert", "sheet", "banner"] as const;
type Case = (typeof CASES)[number];

const ALERT_DELAY_MS = 1200;
const SHEET_DELAY_MS = 900;
const SHEET_SLIDE_MS = 300;
const SHEET_HEIGHT = 240;
const BANNER_DELAY_MS = 400;
const BANNER_VISIBLE_MS = 2500;
const ROWS = [1, 2, 3, 4, 5, 6] as const;

type Decision = "pending" | "allowed" | "denied";
type PasswordChoice = "not-now" | "save";

export default function LateOverlay() {
  const [active, setActive] = useState<Case>("alert");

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
      {active === "alert" && <AlertCase />}
      {active === "sheet" && <SheetCase />}
      {active === "banner" && <BannerCase />}
    </View>
  );
}

function AlertCase() {
  const [requests, setRequests] = useState(0);
  const [decision, setDecision] = useState<Decision>("pending");
  const [leaked, setLeaked] = useState(0);

  useEffect(() => {
    if (requests === 0) return;
    const timer = setTimeout(() => {
      Alert.alert("Allow tracking?", "The benchmark asks late on purpose.", [
        { text: "Don't Allow", style: "cancel", onPress: () => setDecision("denied") },
        { text: "Allow", onPress: () => setDecision("allowed") },
      ]);
    }, ALERT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [requests]);

  return (
    <View style={styles.fill}>
      <View style={lab.content}>
        <Text style={lab.hint}>
          The alert shows {ALERT_DELAY_MS} ms after the tap. A touch sent before it shows lands on
          the pad.
        </Text>
        <Text testID="tracking-decision" style={lab.status}>
          tracking-decision: {decision}
        </Text>
        <Text testID="leaked-touches" style={lab.status}>
          leaked-touches: {leaked}
        </Text>
        <TouchableOpacity
          testID="request-tracking"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => {
            setDecision("pending");
            setRequests((count) => count + 1);
          }}
        >
          <Text style={lab.buttonText}>Request tracking</Text>
        </TouchableOpacity>
      </View>
      <Pressable
        testID="leak-pad"
        accessibilityLabel="Leak pad"
        style={styles.leakPad}
        onPressIn={() => setLeaked((count) => count + 1)}
      >
        <Text style={lab.hint}>Leak pad</Text>
      </Pressable>
    </View>
  );
}

function SheetCase() {
  const insets = useSafeAreaInsets();
  const [signedIn, setSignedIn] = useState(false);
  const [sheetShown, setSheetShown] = useState(false);
  const [choice, setChoice] = useState<"none" | PasswordChoice>("none");
  const [continued, setContinued] = useState(false);
  const [swallowed, setSwallowed] = useState(0);

  useEffect(() => {
    if (!signedIn) return;
    const timer = setTimeout(() => setSheetShown(true), SHEET_DELAY_MS);
    return () => clearTimeout(timer);
  }, [signedIn]);

  return (
    <>
      <View style={styles.fill}>
        <View style={lab.content}>
          <Text style={lab.hint}>
            A sheet slides up over Continue {SHEET_DELAY_MS} ms after Sign in.
          </Text>
          <Text testID="signed-in" style={lab.status}>
            signed-in: {signedIn ? "yes" : "no"}
          </Text>
          <Text testID="continued" style={lab.status}>
            continued: {continued ? "yes" : "no"}
          </Text>
          <Text testID="swallowed-taps" style={lab.status}>
            swallowed-taps: {swallowed}
          </Text>
          <Text testID="password-choice" style={lab.status}>
            password-choice: {choice}
          </Text>
          <TouchableOpacity
            testID="sign-in"
            accessibilityRole="button"
            style={lab.button}
            onPress={() => setSignedIn(true)}
          >
            <Text style={lab.buttonText}>Sign in</Text>
          </TouchableOpacity>
        </View>
        <TouchableOpacity
          testID="continue"
          accessibilityRole="button"
          style={[lab.button, styles.anchored, { bottom: insets.bottom + 16 }]}
          onPress={() => setContinued(true)}
        >
          <Text style={lab.buttonText}>Continue</Text>
        </TouchableOpacity>
      </View>
      {sheetShown && (
        <PasswordSheet
          bottomInset={insets.bottom}
          onSwallow={() => setSwallowed((count) => count + 1)}
          onChoice={setChoice}
          onClosed={() => setSheetShown(false)}
        />
      )}
    </>
  );
}

function PasswordSheet({
  bottomInset,
  onSwallow,
  onChoice,
  onClosed,
}: {
  bottomInset: number;
  onSwallow: () => void;
  onChoice: (choice: PasswordChoice) => void;
  onClosed: () => void;
}) {
  const offset = useAnimatedValue(SHEET_HEIGHT);
  const closing = useRef<Animated.CompositeAnimation | null>(null);

  useEffect(() => {
    const rise = Animated.timing(offset, {
      toValue: 0,
      duration: SHEET_SLIDE_MS,
      useNativeDriver: true,
    });
    rise.start();
    return () => {
      rise.stop();
      closing.current?.stop();
    };
  }, [offset]);

  const choose = (choice: PasswordChoice) => {
    if (closing.current !== null) return;
    onChoice(choice);
    closing.current = Animated.timing(offset, {
      toValue: SHEET_HEIGHT,
      duration: SHEET_SLIDE_MS,
      useNativeDriver: true,
    });
    closing.current.start(({ finished }) => {
      if (finished) onClosed();
    });
  };

  return (
    <View style={StyleSheet.absoluteFill}>
      <Pressable
        testID="sheet-backdrop"
        accessibilityLabel="Sheet backdrop"
        style={styles.backdrop}
        onPressIn={onSwallow}
      />
      <Animated.View
        style={[styles.sheet, { paddingBottom: bottomInset, transform: [{ translateY: offset }] }]}
      >
        <Pressable accessible={false} style={styles.sheetBody} onPressIn={onSwallow}>
          <Text style={lab.heading}>Save password?</Text>
          <View style={lab.line}>
            <TouchableOpacity
              testID="save-password-not-now"
              accessibilityRole="button"
              style={[lab.button, lab.buttonMuted, styles.fill]}
              onPress={() => choose("not-now")}
            >
              <Text style={lab.buttonText}>Not now</Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID="save-password-save"
              accessibilityRole="button"
              style={[lab.button, styles.fill]}
              onPress={() => choose("save")}
            >
              <Text style={lab.buttonText}>Save</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

function BannerCase() {
  const [armed, setArmed] = useState(0);
  const [bannerShown, setBannerShown] = useState(false);
  const [rowPressed, setRowPressed] = useState("none");
  const [bannerPresses, setBannerPresses] = useState(0);

  useEffect(() => {
    if (armed === 0) return;
    const show = setTimeout(() => setBannerShown(true), BANNER_DELAY_MS);
    const hide = setTimeout(() => setBannerShown(false), BANNER_DELAY_MS + BANNER_VISIBLE_MS);
    return () => {
      clearTimeout(show);
      clearTimeout(hide);
    };
  }, [armed]);

  return (
    <View style={styles.fill}>
      <View style={lab.content}>
        <Text style={lab.hint}>
          A banner covers rows 2 to 4 from {BANNER_DELAY_MS} ms after Arm, for {BANNER_VISIBLE_MS} ms.
        </Text>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {rowPressed}
        </Text>
        <Text testID="banner-presses" style={lab.status}>
          banner-presses: {bannerPresses}
        </Text>
        <TouchableOpacity
          testID="arm-banner"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => {
            setBannerShown(false);
            setArmed((count) => count + 1);
          }}
        >
          <Text style={lab.buttonText}>Arm banner</Text>
        </TouchableOpacity>
      </View>
      <View>
        {ROWS.map((row) => (
          <TouchableOpacity
            key={row}
            testID={`late-row-${row}`}
            accessibilityRole="button"
            style={lab.row}
            onPress={() => setRowPressed(`late-row-${row}`)}
          >
            <Text style={lab.rowText}>Late row {row}</Text>
          </TouchableOpacity>
        ))}
        {bannerShown && (
          <Pressable
            testID="late-banner"
            style={styles.banner}
            onPressIn={() => setBannerPresses((count) => count + 1)}
          >
            <Text style={lab.heading}>Limited offer</Text>
            <Text style={lab.hint}>This banner leaves on its own.</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  leakPad: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f3f4f6",
  },
  anchored: {
    position: "absolute",
    left: 12,
    right: 12,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: SHEET_HEIGHT,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    backgroundColor: "#fff",
  },
  sheetBody: {
    flex: 1,
    padding: 16,
    gap: 12,
  },
  banner: {
    position: "absolute",
    top: ROW_HEIGHT,
    left: 0,
    right: 0,
    height: ROW_HEIGHT * 3,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    backgroundColor: "#fde68a",
  },
});
