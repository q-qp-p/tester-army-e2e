import { useEffect, useState } from "react";
import {
  Animated,
  Easing,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useAnimatedValue,
  useWindowDimensions,
  View,
} from "react-native";

import { lab } from "./labStyles";

const TICK_MS = 100;
const CHURN_MS = 250;
const SPIN_MS = 900;
const PULSE_MS = 600;
const SHIMMER_MS = 1100;
const SHIMMER_WIDTH = 80;
const ROWS = [1, 2, 3, 4, 5] as const;

function useCounter(intervalMs: number) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setCount((current) => current + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);

  return count;
}

export default function NeverSettles() {
  const [targetPresses, setTargetPresses] = useState(0);
  const [echo, setEcho] = useState("");
  const [rowPressed, setRowPressed] = useState("none");

  return (
    <View style={lab.screen}>
      <View style={lab.content}>
        <Motion />
        <Ticker />
        <Text testID="target-presses" style={lab.status}>
          target-presses: {targetPresses}
        </Text>
        <Text testID="settle-echo" style={lab.status}>
          settle-echo: {echo}
        </Text>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {rowPressed}
        </Text>
        <TouchableOpacity
          testID="settle-target"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => setTargetPresses((count) => count + 1)}
        >
          <Text style={lab.buttonText}>Tap target</Text>
        </TouchableOpacity>
        <TextInput
          testID="settle-input"
          placeholder="Type while the screen moves"
          autoCapitalize="none"
          autoCorrect={false}
          style={lab.input}
          onChangeText={setEcho}
        />
      </View>
      <ChurnRows onPress={setRowPressed} />
    </View>
  );
}

function Motion() {
  const { width } = useWindowDimensions();
  const spin = useAnimatedValue(0);
  const pulse = useAnimatedValue(1);
  const shimmer = useAnimatedValue(0);

  useEffect(() => {
    const loops = [
      Animated.loop(
        Animated.timing(spin, {
          toValue: 1,
          duration: SPIN_MS,
          easing: Easing.linear,
          useNativeDriver: true,
        }),
      ),
      Animated.loop(
        Animated.sequence([
          Animated.timing(pulse, { toValue: 0.35, duration: PULSE_MS, useNativeDriver: true }),
          Animated.timing(pulse, { toValue: 1, duration: PULSE_MS, useNativeDriver: true }),
        ]),
      ),
      Animated.loop(
        Animated.timing(shimmer, {
          toValue: 1,
          duration: SHIMMER_MS,
          easing: Easing.linear,
          useNativeDriver: true,
        }),
      ),
    ];
    for (const loop of loops) loop.start();
    return () => {
      for (const loop of loops) loop.stop();
    };
  }, [spin, pulse, shimmer]);

  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const sweep = shimmer.interpolate({ inputRange: [0, 1], outputRange: [-SHIMMER_WIDTH, width] });

  return (
    <>
      <View style={lab.line}>
        <Animated.View testID="spinner" style={[styles.spinner, { transform: [{ rotate }] }]} />
        <Animated.View testID="pulse-banner" style={[styles.pulseBanner, { opacity: pulse }]}>
          <Text style={styles.pulseText}>Syncing in the background</Text>
        </Animated.View>
      </View>
      <View testID="skeleton" style={styles.skeleton}>
        <Animated.View style={[styles.shimmer, { transform: [{ translateX: sweep }] }]} />
      </View>
    </>
  );
}

function Ticker() {
  const tick = useCounter(TICK_MS);

  return (
    <Text testID="ticker" style={lab.status}>
      tick: {tick}
    </Text>
  );
}

function ChurnRows({ onPress }: { onPress: (row: string) => void }) {
  const updates = useCounter(CHURN_MS);

  return (
    <View>
      {ROWS.map((row) => (
        <TouchableOpacity
          key={row}
          testID={`churn-row-${row}`}
          accessibilityRole="button"
          style={lab.row}
          onPress={() => onPress(`churn-row-${row}`)}
        >
          <Text style={lab.rowText}>Churn row {row}</Text>
          <Text style={lab.hint}>updated {updates}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  spinner: {
    width: 24,
    height: 24,
    borderWidth: 3,
    borderRadius: 12,
    borderColor: "#d1d5db",
    borderTopColor: "#2563eb",
  },
  pulseBanner: {
    flex: 1,
    height: 28,
    justifyContent: "center",
    paddingHorizontal: 10,
    borderRadius: 6,
    backgroundColor: "#fde68a",
  },
  pulseText: {
    fontSize: 12,
    fontWeight: "600",
  },
  skeleton: {
    height: 16,
    overflow: "hidden",
    borderRadius: 4,
    backgroundColor: "#e5e7eb",
  },
  shimmer: {
    width: SHIMMER_WIDTH,
    height: 16,
    backgroundColor: "#f9fafb",
  },
});
