import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  useAnimatedValue,
  View,
  type ViewProps,
} from "react-native";
import {
  cancelAnimation,
  Easing as UiEasing,
  ReduceMotion,
  type SharedValue,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { lab } from "../labStyles";

const SPEED_PER_SECOND = 160;

function travelMs(distance: number) {
  return (distance / SPEED_PER_SECOND) * 1000;
}

export function useAnimatedLoop(durationMs: number) {
  const progress = useAnimatedValue(0);

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: durationMs,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [progress, durationMs]);

  return progress;
}

export function useBounce(from: number, to: number, oneWayMs = travelMs(Math.abs(to - from))) {
  const progress = useAnimatedLoop(2 * oneWayMs);
  return useMemo(
    () => progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: [from, to, from] }),
    [progress, from, to],
  );
}

type FrameBounceProps = ViewProps & { property: "left" | "width"; from: number; to: number };

export function FrameBounce({ property, from, to, style, ...view }: FrameBounceProps) {
  const [value, setValue] = useState(from);

  useEffect(() => {
    const oneWayMs = travelMs(Math.abs(to - from));
    let since: number | undefined;
    let handle = requestAnimationFrame(function next(now: number) {
      since ??= now;
      const lap = ((now - since) / oneWayMs) % 2;
      setValue(from + (to - from) * (lap < 1 ? lap : 2 - lap));
      handle = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(handle);
  }, [from, to]);

  return <View {...view} style={[style, property === "left" ? { left: value } : { width: value }]} />;
}

export function useUiBounce(distance: number): SharedValue<number> {
  const offset = useSharedValue(0);

  useEffect(() => {
    offset.value = withRepeat(
      withTiming(distance, {
        duration: travelMs(distance),
        easing: UiEasing.linear,
        reduceMotion: ReduceMotion.Never,
      }),
      -1,
      true,
      undefined,
      ReduceMotion.Never,
    );
    return () => cancelAnimation(offset);
  }, [offset, distance]);

  return offset;
}

export function useFrameCount() {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    let handle = requestAnimationFrame(function next() {
      setFrame((current) => current + 1);
      handle = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(handle);
  }, []);

  return frame;
}

export function useTicks(intervalMs: number) {
  const [ticks, setTicks] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTicks((current) => current + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);

  return ticks;
}

export function useCount(): [number, () => void] {
  const [count, setCount] = useState(0);
  const bump = useCallback(() => setCount((current) => current + 1), []);
  return [count, bump];
}

export function usePressList(): [string, (entry: string | number) => void] {
  const [entries, setEntries] = useState<string[]>([]);
  const record = useCallback(
    (entry: string | number) => setEntries((current) => [...current, String(entry)]),
    [],
  );
  return [entries.length === 0 ? "none" : entries.join(","), record];
}

export function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

export function CaseArea({ children, onMiss }: { children: ReactNode; onMiss: () => void }) {
  return (
    <Pressable accessible={false} style={styles.area} onPressIn={onMiss}>
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  area: { flex: 1 },
});
