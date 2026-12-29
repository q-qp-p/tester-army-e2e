import { useEffect, useState } from "react";
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  useAnimatedValue,
  useWindowDimensions,
  View,
} from "react-native";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["shift", "swap", "advance", "late-handler"] as const;
type Case = (typeof CASES)[number];

const SHIFT_DELAY_MS = 500;
const SWAP_DELAY_MS = 600;
const ADVANCE_SLIDE_MS = 350;
const LATE_READY_MS = 700;
const LAST_STEP = 3;
const ROWS = [1, 2, 3, 4, 5, 6] as const;

export default function MovingTargets() {
  const [active, setActive] = useState<Case>("shift");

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
      {active === "shift" && <ShiftCase />}
      {active === "swap" && <SwapCase />}
      {active === "advance" && <AdvanceCase />}
      {active === "late-handler" && <LateHandlerCase />}
    </View>
  );
}

function ShiftCase() {
  const [restarts, setRestarts] = useState(0);
  const [shifted, setShifted] = useState(false);
  const [rowPressed, setRowPressed] = useState("none");

  useEffect(() => {
    if (restarts === 0) return;
    const timer = setTimeout(() => setShifted(true), SHIFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [restarts]);

  return (
    <View style={styles.fill}>
      <View style={lab.content}>
        <Text style={lab.hint}>The rows move down {SHIFT_DELAY_MS} ms after Restart shift.</Text>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {rowPressed}
        </Text>
        <Text testID="shift-state" style={lab.status}>
          shift-state: {shifted ? "after" : "before"}
        </Text>
        <TouchableOpacity
          testID="restart-shift"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => {
            setShifted(false);
            setRowPressed("none");
            setRestarts((count) => count + 1);
          }}
        >
          <Text style={lab.buttonText}>Restart shift</Text>
        </TouchableOpacity>
      </View>
      {shifted && (
        <View testID="shift-banner" style={styles.shiftBanner}>
          <Text style={lab.heading}>Free delivery today</Text>
        </View>
      )}
      {ROWS.map((row) => (
        <TouchableOpacity
          key={row}
          testID={`shift-row-${row}`}
          accessibilityRole="button"
          style={lab.row}
          onPress={() => setRowPressed(`shift-row-${row}`)}
        >
          <Text style={lab.rowText}>Shift row {row}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function SwapCase() {
  const [prepared, setPrepared] = useState(0);
  const [swapped, setSwapped] = useState(false);
  const [archivePresses, setArchivePresses] = useState(0);
  const [deletePresses, setDeletePresses] = useState(0);

  useEffect(() => {
    if (prepared === 0) return;
    const timer = setTimeout(() => setSwapped(true), SWAP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [prepared]);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Delete takes the place of Archive {SWAP_DELAY_MS} ms after Prepare swap.
      </Text>
      <Text testID="swap-state" style={lab.status}>
        swap-state: {swapped ? "delete" : "archive"}
      </Text>
      <Text testID="archive-presses" style={lab.status}>
        archive-presses: {archivePresses}
      </Text>
      <Text testID="delete-presses" style={lab.status}>
        delete-presses: {deletePresses}
      </Text>
      <TouchableOpacity
        testID="prepare-swap"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => {
          setSwapped(false);
          setPrepared((count) => count + 1);
        }}
      >
        <Text style={lab.buttonText}>Prepare swap</Text>
      </TouchableOpacity>
      {swapped ? (
        <TouchableOpacity
          key="delete"
          testID="delete"
          accessibilityRole="button"
          style={[lab.button, lab.buttonDanger]}
          onPress={() => setDeletePresses((count) => count + 1)}
        >
          <Text style={lab.buttonText}>Delete</Text>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          key="archive"
          testID="archive"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => setArchivePresses((count) => count + 1)}
        >
          <Text style={lab.buttonText}>Archive</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function AdvanceCase() {
  const [step, setStep] = useState(1);
  const [presses, setPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Each step slides in with its own Next step button, in the place of the last one.
      </Text>
      <Text testID="step" style={lab.status}>
        step: {step}
      </Text>
      <Text testID="advance-presses" style={lab.status}>
        advance-presses: {presses}
      </Text>
      <View style={styles.wizard}>
        <WizardStep
          key={step}
          step={step}
          onNext={() => {
            setPresses((count) => count + 1);
            setStep((current) => Math.min(current + 1, LAST_STEP));
          }}
        />
      </View>
    </View>
  );
}

function WizardStep({ step, onNext }: { step: number; onNext: () => void }) {
  const { width } = useWindowDimensions();
  const offset = useAnimatedValue(step === 1 ? 0 : width);

  useEffect(() => {
    const slide = Animated.timing(offset, {
      toValue: 0,
      duration: ADVANCE_SLIDE_MS,
      useNativeDriver: true,
    });
    slide.start();
    return () => slide.stop();
  }, [offset]);

  return (
    <Animated.View style={[styles.wizardStep, { transform: [{ translateX: offset }] }]}>
      <Text style={lab.heading}>
        Wizard page {step} of {LAST_STEP}
      </Text>
      <TouchableOpacity
        testID="next-step"
        accessibilityRole="button"
        style={lab.button}
        onPress={onNext}
      >
        <Text style={lab.buttonText}>Next step</Text>
      </TouchableOpacity>
    </Animated.View>
  );
}

function LateHandlerCase() {
  const [shows, setShows] = useState(0);
  const [latePresses, setLatePresses] = useState(0);
  const [earlyPresses, setEarlyPresses] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        The button mounts disabled and takes presses only {LATE_READY_MS} ms later.
      </Text>
      <Text testID="late-presses" style={lab.status}>
        late-presses: {latePresses}
      </Text>
      <Text testID="early-presses" style={lab.status}>
        early-presses: {earlyPresses}
      </Text>
      <TouchableOpacity
        testID="show-late"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setShows((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Show late button</Text>
      </TouchableOpacity>
      {shows > 0 && (
        <LateButton
          key={shows}
          onEarlyPress={() => setEarlyPresses((count) => count + 1)}
          onPress={() => setLatePresses((count) => count + 1)}
        />
      )}
    </View>
  );
}

function LateButton({ onEarlyPress, onPress }: { onEarlyPress: () => void; onPress: () => void }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setReady(true), LATE_READY_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <Pressable accessible={false} onPressIn={onEarlyPress}>
      <TouchableOpacity
        testID="late-button"
        accessibilityRole="button"
        accessibilityState={{ disabled: !ready }}
        disabled={!ready}
        style={[lab.button, !ready && lab.buttonMuted]}
        onPress={onPress}
      >
        <Text style={lab.buttonText}>{ready ? "Ready" : "Preparing"}</Text>
      </TouchableOpacity>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shiftBanner: {
    height: ROW_HEIGHT,
    justifyContent: "center",
    paddingHorizontal: 16,
    backgroundColor: "#fde68a",
  },
  wizard: {
    overflow: "hidden",
  },
  wizardStep: {
    gap: 8,
  },
});
