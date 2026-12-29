import { useEffect, useRef, useState } from "react";
import { type GestureResponderEvent, Pressable, StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { lab } from "./labStyles";

const CASES = ["double", "hold", "repeat", "press-in"] as const;
type Case = (typeof CASES)[number];

const PAIR_MIN_MS = 40;
const PAIR_MAX_MS = 300;
const SINGLE_GRACE_MS = 150;
const LONG_HOLD_MS = 500;
const VERY_LONG_HOLD_MS = 2000;
const TRIPLE_WINDOW_MS = 600;
const LONG_ONLY_DELAY_MS = 400;

export default function TapTiming() {
  const [current, setCurrent] = useState<Case>("double");

  return (
    <View style={lab.screen}>
      <View testID="case-tabs" accessibilityRole="tablist" style={lab.tabRow}>
        {CASES.map((name) => {
          const selected = current === name;
          return (
            <Pressable
              key={name}
              testID={`tab-${name}`}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              style={[lab.tab, selected && lab.tabSelected]}
              onPress={() => setCurrent(name)}
            >
              <Text style={[lab.tabText, selected && lab.tabTextSelected]}>{name}</Text>
            </Pressable>
          );
        })}
      </View>
      {current === "double" && <DoubleCase />}
      {current === "hold" && <HoldCase />}
      {current === "repeat" && <RepeatCase />}
      {current === "press-in" && <PressInCase />}
    </View>
  );
}

function DoubleCase() {
  const [doubles, setDoubles] = useState(0);
  const [tooFast, setTooFast] = useState(0);
  const [singles, setSingles] = useState(0);
  const [touches, setTouches] = useState(0);
  const [lastGap, setLastGap] = useState("none");
  const waiting = useRef<{ at: number; timer: ReturnType<typeof setTimeout> } | null>(null);

  useEffect(
    () => () => {
      if (waiting.current !== null) clearTimeout(waiting.current.timer);
    },
    [],
  );

  const waitForPartner = (at: number) => {
    const closeUnpairedTouch = () => {
      waiting.current = null;
      setSingles((count) => count + 1);
    };
    const timer = setTimeout(closeUnpairedTouch, PAIR_MAX_MS + SINGLE_GRACE_MS);
    waiting.current = { at, timer };
  };

  const touched = (event: GestureResponderEvent) => {
    const at = event.nativeEvent.timestamp;
    const first = waiting.current;
    setTouches((count) => count + 1);
    if (first === null) {
      waitForPartner(at);
      return;
    }
    clearTimeout(first.timer);
    waiting.current = null;
    const gap = Math.round(at - first.at);
    setLastGap(String(gap));
    if (gap > PAIR_MAX_MS) {
      setSingles((count) => count + 1);
      waitForPartner(at);
    } else if (gap < PAIR_MIN_MS) {
      setTooFast((count) => count + 1);
    } else {
      setDoubles((count) => count + 1);
    }
  };

  return (
    <View style={lab.content}>
      <View style={styles.statuses}>
        <Text testID="double-taps" style={lab.status}>
          double-taps: {doubles}
        </Text>
        <Text testID="too-fast-pairs" style={lab.status}>
          too-fast-pairs: {tooFast}
        </Text>
        <Text testID="single-taps" style={lab.status}>
          single-taps: {singles}
        </Text>
        <Text testID="touches" style={lab.status}>
          touches: {touches}
        </Text>
        <Text testID="last-gap" style={lab.status}>
          last-gap: {lastGap}
        </Text>
      </View>
      <Pressable testID="double-pad" accessibilityRole="button" style={styles.pad} onTouchStart={touched}>
        <Text style={lab.heading}>Double tap pad</Text>
        <Text style={lab.hint}>Two touches 40 to 300 ms apart make one double tap.</Text>
      </Pressable>
    </View>
  );
}

function HoldCase() {
  const [short, setShort] = useState(0);
  const [long, setLong] = useState(0);
  const [veryLong, setVeryLong] = useState(0);
  const [lastHold, setLastHold] = useState("none");
  const pressedAt = useRef<number | null>(null);

  const released = (event: GestureResponderEvent) => {
    if (pressedAt.current === null) return;
    const held = Math.round(event.nativeEvent.timestamp - pressedAt.current);
    pressedAt.current = null;
    setLastHold(String(held));
    if (held < LONG_HOLD_MS) setShort((count) => count + 1);
    else if (held < VERY_LONG_HOLD_MS) setLong((count) => count + 1);
    else setVeryLong((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <View style={styles.statuses}>
        <Text testID="short-holds" style={lab.status}>
          short-holds: {short}
        </Text>
        <Text testID="long-holds" style={lab.status}>
          long-holds: {long}
        </Text>
        <Text testID="very-long-holds" style={lab.status}>
          very-long-holds: {veryLong}
        </Text>
        <Text testID="last-hold" style={lab.status}>
          last-hold: {lastHold}
        </Text>
      </View>
      <Pressable
        testID="hold-pad"
        accessibilityRole="button"
        style={styles.pad}
        onPressIn={(event) => {
          pressedAt.current = event.nativeEvent.timestamp;
        }}
        onPressOut={released}
      >
        <Text style={lab.heading}>Hold pad</Text>
        <Text style={lab.hint}>Short under 500 ms, long under 2000 ms, very long from there.</Text>
      </Pressable>
    </View>
  );
}

function RepeatCase() {
  const [count, setCount] = useState(0);
  const [triples, setTriples] = useState(0);
  const [lastSpan, setLastSpan] = useState("none");
  const recent = useRef<number[]>([]);

  const touched = (event: GestureResponderEvent) => {
    const times = [...recent.current, event.nativeEvent.timestamp].slice(-3);
    recent.current = times;
    const [first, , third] = times;
    if (first === undefined || third === undefined) return;
    const span = Math.round(third - first);
    setLastSpan(String(span));
    if (span > TRIPLE_WINDOW_MS) return;
    recent.current = [];
    setTriples((total) => total + 1);
  };

  return (
    <View style={lab.content}>
      <View style={styles.statuses}>
        <Text testID="count" style={lab.status}>
          count: {count}
        </Text>
        <Text testID="triple-taps" style={lab.status}>
          triple-taps: {triples}
        </Text>
        <Text testID="last-span" style={lab.status}>
          last-span: {lastSpan}
        </Text>
      </View>
      <TouchableOpacity
        testID="repeat-button"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setCount((total) => total + 1)}
      >
        <Text style={lab.buttonText}>Count a tap</Text>
      </TouchableOpacity>
      <Pressable testID="triple-pad" accessibilityRole="button" style={styles.pad} onTouchStart={touched}>
        <Text style={lab.heading}>Triple tap pad</Text>
        <Text style={lab.hint}>Three touches within 600 ms make one triple tap.</Text>
      </Pressable>
    </View>
  );
}

function PressInCase() {
  const [pressIns, setPressIns] = useState(0);
  const [longOnly, setLongOnly] = useState(0);

  return (
    <View style={lab.content}>
      <View style={styles.statuses}>
        <Text testID="press-ins" style={lab.status}>
          press-ins: {pressIns}
        </Text>
        <Text testID="long-only" style={lab.status}>
          long-only: {longOnly}
        </Text>
      </View>
      <Pressable
        testID="press-in-pad"
        accessibilityRole="button"
        style={styles.pad}
        onPressIn={() => setPressIns((count) => count + 1)}
      >
        <Text style={lab.heading}>Press in pad</Text>
        <Text style={lab.hint}>Acts when the finger lands, not when it lifts.</Text>
      </Pressable>
      <Pressable
        testID="long-only-pad"
        accessibilityRole="button"
        style={styles.pad}
        delayLongPress={LONG_ONLY_DELAY_MS}
        onLongPress={() => setLongOnly((count) => count + 1)}
      >
        <Text style={lab.heading}>Long only pad</Text>
        <Text style={lab.hint}>Acts on a 400 ms hold and ignores a tap.</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  statuses: { flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 2 },
  pad: {
    height: 140,
    padding: 12,
    gap: 4,
    borderRadius: 8,
    backgroundColor: "#dfe8f6",
    alignItems: "center",
    justifyContent: "center",
  },
});
