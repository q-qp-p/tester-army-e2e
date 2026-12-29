import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";

import { lab } from "./labStyles";

const CASES = ["js", "submit", "slow", "burst"] as const;
type Case = (typeof CASES)[number];

const JS_BLOCK_MS = 3000;
const SUBMIT_BLOCK_MS = 2500;
const LOAD_MS = 6000;
const BURST_UPDATES = 200;
const BURST_MS = 2000;
const BURST_STEP_MS = BURST_MS / BURST_UPDATES;

type Load = "idle" | "loading" | "loaded";

function blockJs(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) continue;
}

export default function BusyApp() {
  const [active, setActive] = useState<Case>("js");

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
      {active === "js" && <JsCase />}
      {active === "submit" && <SubmitCase />}
      {active === "slow" && <SlowCase />}
      {active === "burst" && <BurstCase />}
    </View>
  );
}

function JsCase() {
  const [blocks, setBlocks] = useState(0);
  const [quickPresses, setQuickPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Block JS holds the JavaScript thread for {JS_BLOCK_MS} ms. Taps sent meanwhile count once
        it is free.
      </Text>
      <Text testID="block-status" style={lab.status}>
        block-status: {blocks === 0 ? "idle" : `done ${blocks}`}
      </Text>
      <Text testID="quick-presses" style={lab.status}>
        quick-presses: {quickPresses}
      </Text>
      <TouchableOpacity
        testID="block-js"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => {
          blockJs(JS_BLOCK_MS);
          setBlocks((count) => count + 1);
        }}
      >
        <Text style={lab.buttonText}>Block JS</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="quick-tap"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setQuickPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Quick tap</Text>
      </TouchableOpacity>
    </View>
  );
}

function SubmitCase() {
  const [submitted, setSubmitted] = useState("none");

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Return holds the JavaScript thread for {SUBMIT_BLOCK_MS} ms before the text shows.
      </Text>
      <Text testID="submitted" style={lab.status}>
        submitted: {submitted}
      </Text>
      <TextInput
        testID="busy-input"
        placeholder="Type, then press return"
        autoCapitalize="none"
        autoCorrect={false}
        style={lab.input}
        onSubmitEditing={(event) => {
          const { text } = event.nativeEvent;
          blockJs(SUBMIT_BLOCK_MS);
          setSubmitted(text);
        }}
      />
    </View>
  );
}

function SlowCase() {
  const [load, setLoad] = useState<Load>("idle");

  useEffect(() => {
    if (load !== "loading") return;
    const timer = setTimeout(() => setLoad("loaded"), LOAD_MS);
    return () => clearTimeout(timer);
  }, [load]);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>Load takes {LOAD_MS} ms.</Text>
      <Text testID="load-status" style={lab.status}>
        load-status: {load}
      </Text>
      <TouchableOpacity
        testID="load"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setLoad("loading")}
      >
        <Text style={lab.buttonText}>Load</Text>
      </TouchableOpacity>
      <View style={styles.spinnerSlot}>
        {load === "loading" && <ActivityIndicator testID="load-spinner" />}
      </View>
    </View>
  );
}

function BurstCase() {
  const [bursts, setBursts] = useState(0);
  const [burstCount, setBurstCount] = useState(0);
  const [targetPresses, setTargetPresses] = useState(0);

  useEffect(() => {
    if (bursts === 0) return;
    const started = Date.now();
    let updates = 0;
    const timer = setInterval(() => {
      const due = Math.min(BURST_UPDATES, Math.floor((Date.now() - started) / BURST_STEP_MS));
      while (updates < due) {
        updates += 1;
        setBurstCount(updates);
      }
      if (updates === BURST_UPDATES) clearInterval(timer);
    }, BURST_STEP_MS);
    return () => clearInterval(timer);
  }, [bursts]);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Start burst makes {BURST_UPDATES} state updates over {BURST_MS} ms.
      </Text>
      <Text testID="burst-count" style={lab.status}>
        burst-count: {burstCount}
      </Text>
      <Text testID="burst-target-presses" style={lab.status}>
        burst-target-presses: {targetPresses}
      </Text>
      <TouchableOpacity
        testID="start-burst"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => {
          setBurstCount(0);
          setBursts((count) => count + 1);
        }}
      >
        <Text style={lab.buttonText}>Start burst</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="burst-target"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setTargetPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Burst target</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  spinnerSlot: {
    height: 36,
    justifyContent: "center",
  },
});
