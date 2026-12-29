import { useEffect, useState } from "react";
import {
  type AccessibilityActionEvent,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  ToastAndroid,
  TouchableOpacity,
  View,
} from "react-native";

import { lab } from "./labStyles";

const CASES = ["disclosure", "selection", "adjustable", "states", "names", "live"] as const;
type Case = (typeof CASES)[number];

const FAQS = [
  { id: 1, question: "How do refunds work?", answer: "Refunds reach your card in five days." },
  { id: 2, question: "Can I change my plan?", answer: "Plans change at the next billing date." },
  { id: 3, question: "Where is my invoice?", answer: "Invoices are emailed every month." },
] as const;

const RANGES = [
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
] as const;
type Range = (typeof RANGES)[number]["id"];

const PICKS = [
  { id: 1, label: "Apples" },
  { id: 2, label: "Bread" },
  { id: 3, label: "Coffee" },
  { id: 4, label: "Dates" },
  { id: 5, label: "Eggs" },
] as const;

const STARS = [1, 2, 3, 4, 5] as const;
const MIN_RATING = 1;
const MAX_RATING = 5;
const RATING_ACTIONS = [{ name: "increment" }, { name: "decrement" }];
const RATING_STEPS: Record<string, number> = { increment: 1, decrement: -1 };

type CheckState = "mixed" | "checked" | "unchecked";
const NEXT_CHECK: Record<CheckState, CheckState> = { mixed: "checked", checked: "unchecked", unchecked: "mixed" };
const CHECKED: Record<CheckState, boolean | "mixed"> = { mixed: "mixed", checked: true, unchecked: false };
const CHECK_MARK: Record<CheckState, string> = { mixed: "-", checked: "✓", unchecked: "" };

const TOAST_MS = 1500;
const LOGO_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAAHElEQVQI12P4//8/w38GIAXDIBKE0DHxgljNBAAO9TXL0Y4OHwAAAABJRU5ErkJggg==";

export default function AccessibilityStates() {
  const [active, setActive] = useState<Case>("disclosure");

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
      {active === "disclosure" && <DisclosureCase />}
      {active === "selection" && <SelectionCase />}
      {active === "adjustable" && <AdjustableCase />}
      {active === "states" && <StatesCase />}
      {active === "names" && <NamesCase />}
      {active === "live" && <LiveCase />}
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
    <Pressable testID={id} accessibilityRole="button" style={lab.button} onPress={onPress}>
      <Text style={lab.buttonText}>{label}</Text>
    </Pressable>
  );
}

function DisclosureCase() {
  const [open, setOpen] = useState<number | null>(null);
  const [toggles, setToggles] = useState(0);

  const toggle = (id: number) => {
    setToggles((count) => count + 1);
    setOpen((current) => (current === id ? null : id));
  };

  return (
    <ScrollView contentContainerStyle={lab.content}>
      <View style={lab.line}>
        <Status id="open-panel" value={open ?? "none"} />
        <Status id="toggle-count" value={toggles} />
      </View>
      {FAQS.map((faq) => (
        <View key={faq.id} style={styles.faq}>
          <Pressable
            testID={`faq-${faq.id}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: open === faq.id }}
            style={styles.faqHeader}
            onPress={() => toggle(faq.id)}
          >
            <Text style={lab.rowText}>{faq.question}</Text>
            <View style={[styles.chevron, open === faq.id && styles.chevronOpen]} />
          </Pressable>
          {open === faq.id && (
            <Text testID={`faq-panel-${faq.id}`} style={styles.faqPanel}>
              {faq.answer}
            </Text>
          )}
        </View>
      ))}
    </ScrollView>
  );
}

function SelectionCase() {
  const [range, setRange] = useState<Range>("day");
  const [picked, setPicked] = useState<readonly number[]>([]);

  const togglePick = (id: number) => {
    setPicked((current) => (current.includes(id) ? current.filter((row) => row !== id) : [...current, id]));
  };

  const rows = PICKS.filter((pick) => picked.includes(pick.id))
    .map((pick) => pick.id)
    .join(",");

  return (
    <ScrollView contentContainerStyle={lab.content}>
      <View style={lab.line}>
        <Status id="range" value={range} />
        <Status id="selected-count" value={picked.length} />
      </View>
      <Status id="selected-rows" value={rows === "" ? "none" : rows} />
      <View testID="range-segments" accessibilityRole="tablist" style={styles.segments}>
        {RANGES.map((option) => (
          <Pressable
            key={option.id}
            testID={`segment-${option.id}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: range === option.id }}
            style={[styles.segment, range === option.id && styles.segmentSelected]}
            onPress={() => setRange(option.id)}
          >
            <Text style={[lab.tabText, range === option.id && lab.tabTextSelected]}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
      <View>
        {PICKS.map((pick) => (
          <Pressable
            key={pick.id}
            testID={`pick-row-${pick.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected: picked.includes(pick.id) }}
            style={[styles.pickRow, picked.includes(pick.id) && styles.pickRowSelected]}
            onPress={() => togglePick(pick.id)}
          >
            <Text style={lab.rowText}>{pick.label}</Text>
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}

function AdjustableCase() {
  const [rating, setRating] = useState(MIN_RATING);
  const [presses, setPresses] = useState(0);

  const adjust = (event: AccessibilityActionEvent) => {
    const step = RATING_STEPS[event.nativeEvent.actionName] ?? 0;
    setRating((current) => Math.min(MAX_RATING, Math.max(MIN_RATING, current + step)));
  };

  const rate = (star: number) => {
    setPresses((count) => count + 1);
    setRating(star);
  };

  return (
    <ScrollView contentContainerStyle={lab.content}>
      <View style={lab.line}>
        <Status id="rating-value" value={rating} />
        <Status id="star-presses" value={presses} />
      </View>
      <View
        testID="rating-control"
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Rating"
        accessibilityValue={{ min: MIN_RATING, max: MAX_RATING, now: rating, text: `${rating} of ${MAX_RATING}` }}
        accessibilityActions={RATING_ACTIONS}
        onAccessibilityAction={adjust}
        style={styles.rating}
      >
        <Text style={styles.ratingText}>
          {"★".repeat(rating)}
          {"☆".repeat(MAX_RATING - rating)}
        </Text>
      </View>
      <View style={lab.line}>
        {STARS.map((star) => (
          <Pressable
            key={star}
            testID={`star-${star}`}
            accessibilityRole="button"
            accessibilityLabel={`Rate ${star}`}
            style={[lab.button, styles.star, star > rating && lab.buttonMuted]}
            onPress={() => rate(star)}
          >
            <Text style={lab.buttonText}>{star} ★</Text>
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}

function StatesCase() {
  const [presses, setPresses] = useState(0);
  const [check, setCheck] = useState<CheckState>("mixed");

  const countPress = () => setPresses((count) => count + 1);

  return (
    <ScrollView contentContainerStyle={lab.content}>
      <View style={lab.line}>
        <Status id="disabled-presses" value={presses} />
        <Status id="mixed-state" value={check} />
      </View>
      <Pressable accessible={false} focusable={false} style={styles.wrapper} onPress={countPress}>
        <TouchableOpacity
          testID="disabled-button"
          accessibilityRole="button"
          accessibilityState={{ disabled: true }}
          disabled
          style={[lab.button, lab.buttonMuted]}
          onPress={countPress}
        >
          <Text style={lab.buttonText}>Pay now</Text>
        </TouchableOpacity>
      </Pressable>
      <View
        testID="busy-region"
        accessible
        accessibilityLabel="Syncing orders"
        accessibilityState={{ busy: true }}
        style={styles.busy}
      >
        <Text style={lab.rowText}>Syncing orders</Text>
      </View>
      <Pressable
        testID="mixed-checkbox"
        accessibilityRole="checkbox"
        accessibilityLabel="Select all"
        accessibilityState={{ checked: CHECKED[check] }}
        style={[lab.line, styles.checkRow]}
        onPress={() => setCheck((current) => NEXT_CHECK[current])}
      >
        <View style={styles.checkBox}>
          <Text style={styles.checkMark}>{CHECK_MARK[check]}</Text>
        </View>
        <Text style={lab.rowText}>Select all</Text>
      </Pressable>
    </ScrollView>
  );
}

function NamesCase() {
  const [basket, setBasket] = useState(0);
  const [opened, setOpened] = useState(false);
  const [links, setLinks] = useState(0);

  return (
    <ScrollView contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <View style={lab.line}>
        <Status id="basket-count" value={basket} />
        <Status id="row-opened" value={opened ? "yes" : "no"} />
      </View>
      <Status id="link-presses" value={links} />
      <Text testID="heading-main" accessibilityRole="header" style={lab.heading}>
        Invoices
      </Text>
      <View style={lab.line}>
        <Image
          testID="logo-image"
          accessible
          accessibilityRole="image"
          accessibilityLabel="Benchmark logo"
          source={{ uri: LOGO_URI }}
          style={styles.logo}
        />
        <TouchableOpacity
          testID="labelled-button"
          accessibilityRole="button"
          accessibilityLabel="Add to basket"
          style={lab.button}
          onPress={() => setBasket((count) => count + 1)}
        >
          <Text style={lab.buttonText}>Add</Text>
        </TouchableOpacity>
        <Text
          testID="link-out"
          accessibilityRole="link"
          style={styles.link}
          onPress={() => setLinks((count) => count + 1)}
        >
          Billing help
        </Text>
      </View>
      <TouchableOpacity testID="merged-row" style={styles.mergedRow} onPress={() => setOpened(true)}>
        <Text testID="merged-title" style={lab.rowText}>
          Invoice 88
        </Text>
        <Text testID="merged-subtitle" style={lab.hint}>
          Due Friday
        </Text>
      </TouchableOpacity>
      <TextInput testID="empty-field" style={lab.input} placeholder="Coupon code" />
      <TextInput testID="readonly-field" style={lab.input} editable={false} value="locked" />
      <TextInput testID="editable-field" style={lab.input} defaultValue="draft" />
    </ScrollView>
  );
}

function LiveCase() {
  const [saves, setSaves] = useState(0);
  const [toastShown, setToastShown] = useState(false);
  const [nativeToasts, setNativeToasts] = useState(0);

  useEffect(() => {
    if (saves === 0) return;
    const timer = setTimeout(() => setToastShown(false), TOAST_MS);
    return () => clearTimeout(timer);
  }, [saves]);

  const save = () => {
    setSaves((count) => count + 1);
    setToastShown(true);
  };

  const showNativeToast = () => {
    setNativeToasts((count) => count + 1);
    ToastAndroid.show("Saved to drafts", ToastAndroid.SHORT);
  };

  return (
    <View style={lab.screen}>
      <View style={lab.content}>
        <View accessibilityLiveRegion="polite" collapsable={false}>
          <Status id="live-status" value={saves === 0 ? "idle" : `saved ${saves}`} />
        </View>
        <LabButton id="save-draft" label="Save draft" onPress={save} />
        {Platform.OS === "android" && (
          <>
            <Status id="native-toasts" value={nativeToasts} />
            <LabButton id="native-toast" label="Show native toast" onPress={showNativeToast} />
          </>
        )}
      </View>
      {toastShown && (
        <View style={styles.toast}>
          <Text testID="toast-message" style={styles.toastText}>
            Draft saved
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  faq: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#d0d0d0",
    borderRadius: 8,
  },
  faqHeader: {
    minHeight: 48,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  chevron: {
    width: 8,
    height: 8,
    borderRightWidth: 2,
    borderBottomWidth: 2,
    borderColor: "#6b7280",
    transform: [{ rotate: "-45deg" }],
  },
  chevronOpen: { transform: [{ rotate: "45deg" }] },
  faqPanel: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    fontSize: 14,
    color: "#374151",
  },
  segments: {
    flexDirection: "row",
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
  segment: {
    flex: 1,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
  },
  segmentSelected: { backgroundColor: "#1f2937" },
  pickRow: {
    height: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  pickRowSelected: { backgroundColor: "#dbeafe" },
  rating: {
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
  ratingText: { fontSize: 24, color: "#b45309" },
  star: {
    flex: 1,
    paddingHorizontal: 0,
  },
  wrapper: {
    padding: 12,
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
  busy: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#fef3c7",
  },
  checkRow: { minHeight: 44 },
  checkBox: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#6b7280",
    borderRadius: 4,
  },
  checkMark: { fontSize: 14, fontWeight: "700" },
  logo: {
    width: 44,
    height: 44,
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  link: {
    fontSize: 15,
    color: "#2563eb",
    textDecorationLine: "underline",
  },
  mergedRow: {
    minHeight: 56,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#d0d0d0",
    borderRadius: 8,
  },
  toast: {
    position: "absolute",
    left: 24,
    right: 24,
    bottom: 48,
    paddingVertical: 12,
    alignItems: "center",
    borderRadius: 8,
    backgroundColor: "#1f2937",
    pointerEvents: "none",
  },
  toastText: { fontSize: 15, fontWeight: "600", color: "#fff" },
});
