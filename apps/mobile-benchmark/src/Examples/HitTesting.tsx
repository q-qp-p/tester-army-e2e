import { useEffect, useRef, useState } from "react";
import {
  Animated,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useAnimatedValue,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab } from "./labStyles";

const CASES = ["modal", "nested", "wrapped", "link", "oversized", "dropdown"] as const;
type Case = (typeof CASES)[number];

const SHIELD_BUTTON_SIZE = 32;
const SHIELD_GLOW_WIDTH = 160;
const SHIELD_PULSE_MS = 500;
const DROPDOWN_HEIGHT = 44;
const OPTIONS = [
  { id: "alpha", label: "Alpha" },
  { id: "beta", label: "Beta" },
  { id: "gamma", label: "Gamma" },
] as const;

type Option = (typeof OPTIONS)[number]["id"];
type Opened = "none" | "terms" | "privacy" | "agreement";

export default function HitTesting() {
  const [active, setActive] = useState<Case>("modal");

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
      {active === "modal" && <ModalCase />}
      {active === "nested" && <NestedCase />}
      {active === "wrapped" && <WrappedCase />}
      {active === "link" && <LinkCase />}
      {active === "oversized" && <OversizedCase />}
      {active === "dropdown" && <DropdownCase />}
    </View>
  );
}

function ModalCase() {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [backdropPresses, setBackdropPresses] = useState(0);
  const [underPresses, setUnderPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        The open modal draws nothing over the button below, yet its backdrop takes every touch.
      </Text>
      <Text testID="backdrop-presses" style={lab.status}>
        backdrop-presses: {backdropPresses}
      </Text>
      <Text testID="under-presses" style={lab.status}>
        under-presses: {underPresses}
      </Text>
      <TouchableOpacity
        testID="open-transparent-modal"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setOpen(true)}
      >
        <Text style={lab.buttonText}>Open transparent modal</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="under-button"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setUnderPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Under the modal</Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="none" onRequestClose={() => setOpen(false)}>
        <View style={styles.modalRoot}>
          <Pressable
            testID="modal-backdrop"
            accessibilityLabel="Modal backdrop"
            style={StyleSheet.absoluteFill}
            onPressIn={() => setBackdropPresses((count) => count + 1)}
          />
          <View style={[styles.modalCard, { marginBottom: insets.bottom + 12 }]}>
            <Text testID="modal-backdrop-presses" style={lab.status}>
              backdrop-presses: {backdropPresses}
            </Text>
            <Text testID="modal-under-presses" style={lab.status}>
              under-presses: {underPresses}
            </Text>
            <TouchableOpacity
              testID="close-modal"
              accessibilityRole="button"
              style={lab.button}
              onPress={() => setOpen(false)}
            >
              <Text style={lab.buttonText}>Close modal</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function NestedCase() {
  const [cardPresses, setCardPresses] = useState(0);
  const [trackPresses, setTrackPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>The card is one accessible button with another button inside it.</Text>
      <Text testID="card-presses" style={lab.status}>
        card-presses: {cardPresses}
      </Text>
      <Text testID="track-presses" style={lab.status}>
        track-presses: {trackPresses}
      </Text>
      <Pressable
        testID="order-card"
        accessible
        accessibilityRole="button"
        accessibilityLabel="Order 1042 card"
        style={styles.card}
        onPress={() => setCardPresses((count) => count + 1)}
      >
        <View style={styles.fill}>
          <Text style={lab.heading}>Order 1042</Text>
          <Text style={lab.hint}>Two items, arriving Friday</Text>
        </View>
        <TouchableOpacity
          testID="track-order"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => setTrackPresses((count) => count + 1)}
        >
          <Text style={lab.buttonText}>Track</Text>
        </TouchableOpacity>
      </Pressable>
    </View>
  );
}

function WrappedCase() {
  const input = useRef<TextInput>(null);
  const [secret, setSecret] = useState("");

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>The secure field sits inside a pressable row that focuses it.</Text>
      <Text testID="secret-length" style={lab.status}>
        secret-length: {secret.length}
      </Text>
      <Pressable
        testID="secret-wrapper"
        style={styles.wrapper}
        onPress={() => input.current?.focus()}
      >
        <Text style={lab.heading}>Passcode</Text>
        <TextInput
          ref={input}
          testID="wrapped-secret"
          placeholder="Required"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.wrappedInput}
          onChangeText={setSecret}
        />
      </Pressable>
    </View>
  );
}

function LinkCase() {
  const [opened, setOpened] = useState<Opened>("none");
  const [agreed, setAgreed] = useState(false);

  return (
    <View style={lab.content}>
      <Text testID="link-opened" style={lab.status}>
        link-opened: {opened}
      </Text>
      <Text testID="agreed" style={lab.status}>
        agreed: {agreed ? "yes" : "no"}
      </Text>
      <Text testID="terms-paragraph" style={styles.paragraph}>
        By continuing you agree to the{" "}
        <Text
          accessibilityRole="link"
          testID="terms-link"
          style={styles.link}
          onPress={() => setOpened("terms")}
        >
          Terms of Service
        </Text>{" "}
        and the{" "}
        <Text
          accessibilityRole="link"
          testID="privacy-link"
          style={styles.link}
          onPress={() => setOpened("privacy")}
        >
          Privacy Policy
        </Text>
        .
      </Text>
      <Pressable
        testID="agree-checkbox"
        accessibilityRole="checkbox"
        accessibilityState={{ checked: agreed }}
        style={styles.checkboxRow}
        onPress={() => setAgreed((current) => !current)}
      >
        <View style={[styles.checkbox, agreed && styles.checkboxChecked]}>
          {agreed && <Text style={styles.checkboxMark}>✓</Text>}
        </View>
        <Text style={styles.checkboxLabel}>
          Accept the{" "}
          <Text
            accessibilityRole="link"
            testID="agreement-link"
            style={styles.link}
            onPress={() => setOpened("agreement")}
          >
            user agreement
          </Text>
        </Text>
      </Pressable>
    </View>
  );
}

function OversizedCase() {
  const [focused, setFocused] = useState(false);
  const [presses, setPresses] = useState(0);
  const glow = useAnimatedValue(0.15);

  useEffect(() => {
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 0.45, duration: SHIELD_PULSE_MS, useNativeDriver: true }),
        Animated.timing(glow, { toValue: 0.15, duration: SHIELD_PULSE_MS, useNativeDriver: true }),
      ]),
    );
    pulse.start();
    return () => pulse.stop();
  }, [glow]);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        The glow belongs to the small button, reaches over the field, and takes no touches.
      </Text>
      <Text testID="field-focused" style={lab.status}>
        field-focused: {focused ? "yes" : "no"}
      </Text>
      <Text testID="shield-presses" style={lab.status}>
        shield-presses: {presses}
      </Text>
      <View style={lab.line}>
        <TextInput
          testID="shield-field"
          placeholder="Search"
          autoCapitalize="none"
          autoCorrect={false}
          style={[lab.input, styles.fill]}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        <Pressable
          testID="shield-button"
          accessibilityRole="button"
          style={styles.shieldButton}
          onPress={() => setPresses((count) => count + 1)}
        >
          <Animated.View pointerEvents="none" style={[styles.shieldGlow, { opacity: glow }]} />
          <Text style={styles.shieldText}>Go</Text>
        </Pressable>
      </View>
    </View>
  );
}

function DropdownCase() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<"none" | Option>("none");
  const [underPresses, setUnderPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>The menu hangs outside its 44 dp parent, over the button below.</Text>
      <Text testID="selected-option" style={lab.status}>
        selected-option: {selected}
      </Text>
      <Text testID="under-dropdown-presses" style={lab.status}>
        under-dropdown-presses: {underPresses}
      </Text>
      <View style={styles.dropdown}>
        <TouchableOpacity
          testID="open-dropdown"
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          style={lab.button}
          onPress={() => setOpen((current) => !current)}
        >
          <Text style={lab.buttonText}>Open dropdown</Text>
        </TouchableOpacity>
        {open && (
          <View style={styles.menu}>
            {OPTIONS.map((option) => (
              <TouchableOpacity
                key={option.id}
                testID={`option-${option.id}`}
                accessibilityRole="button"
                style={styles.option}
                onPress={() => {
                  setSelected(option.id);
                  setOpen(false);
                }}
              >
                <Text style={lab.rowText}>{option.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
      </View>
      <TouchableOpacity
        testID="under-dropdown"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted, styles.underDropdown]}
        onPress={() => setUnderPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Under the menu</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  modalRoot: {
    flex: 1,
    justifyContent: "flex-end",
  },
  modalCard: {
    marginHorizontal: 12,
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 12,
    backgroundColor: "#fff",
  },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 12,
  },
  wrapper: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 8,
  },
  wrappedInput: {
    flex: 1,
    minHeight: 44,
    fontSize: 16,
  },
  paragraph: {
    maxWidth: 300,
    fontSize: 16,
    lineHeight: 24,
  },
  link: {
    color: "#2563eb",
    textDecorationLine: "underline",
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    width: 300,
    minHeight: 44,
  },
  checkbox: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#6b7280",
    borderRadius: 4,
  },
  checkboxChecked: {
    borderColor: "#1f2937",
    backgroundColor: "#1f2937",
  },
  checkboxMark: {
    fontSize: 14,
    fontWeight: "700",
    color: "#fff",
  },
  checkboxLabel: {
    fontSize: 15,
  },
  shieldButton: {
    width: SHIELD_BUTTON_SIZE,
    height: SHIELD_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: SHIELD_BUTTON_SIZE / 2,
    backgroundColor: "#2563eb",
  },
  shieldGlow: {
    position: "absolute",
    top: 0,
    right: 0,
    width: SHIELD_GLOW_WIDTH,
    height: SHIELD_BUTTON_SIZE,
    borderRadius: SHIELD_BUTTON_SIZE / 2,
    backgroundColor: "#2563eb",
  },
  shieldText: {
    fontSize: 13,
    fontWeight: "700",
    color: "#fff",
  },
  dropdown: {
    height: DROPDOWN_HEIGHT,
    zIndex: 1,
    overflow: "visible",
  },
  menu: {
    position: "absolute",
    top: DROPDOWN_HEIGHT,
    left: 0,
    right: 0,
    zIndex: 10,
    elevation: 8,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 8,
    backgroundColor: "#fff",
  },
  option: {
    height: 44,
    paddingHorizontal: 14,
    justifyContent: "center",
  },
  underDropdown: {
    height: 140,
  },
});
