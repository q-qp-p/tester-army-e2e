import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  BorderlessButton,
  Gesture,
  GestureDetector,
  Pressable as GesturePressable,
  RectButton,
  ScrollView,
  TouchableOpacity as GestureTouchableOpacity,
} from "react-native-gesture-handler";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  FadeOut,
  LayoutAnimationConfig,
  LinearTransition,
  ReduceMotion,
  SlideInLeft,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["buttons", "pan", "swipe-row", "long-press", "layout"] as const;
type Case = (typeof CASES)[number];

const BUTTONS = ["rect", "borderless", "pressable", "opacity", "far"] as const;
type ButtonName = (typeof BUTTONS)[number];
const FILLER_ROWS = Array.from({ length: 12 }, (_, index) => index + 1);

const BOARD_WIDTH = 320;
const BOARD_HEIGHT = 380;
const CARD_WIDTH = 96;
const CARD_HEIGHT = 64;
const ZONE_WIDTH = 140;
const ZONE_HEIGHT = 120;
const ZONE_TOP = BOARD_HEIGHT - ZONE_HEIGHT;
const STRIP_TOP = 150;
const STRIP_HEIGHT = 56;
const HOME_CENTRE_X = BOARD_WIDTH / 2;
const HOME_CENTRE_Y = CARD_HEIGHT / 2;
const SNAP_MS = 150;

type Zone = "none" | "left" | "right";

function zoneUnder(centreX: number, centreY: number): Zone {
  "worklet";
  if (centreY < ZONE_TOP || centreY > BOARD_HEIGHT) return "none";
  if (centreX >= 0 && centreX <= ZONE_WIDTH) return "left";
  if (centreX >= BOARD_WIDTH - ZONE_WIDTH && centreX <= BOARD_WIDTH) return "right";
  return "none";
}

const SWIPE_ROWS = [1, 2, 3, 4, 5] as const;
const ACTION_WIDTH = 88;

const HOLD_MS = 800;

const LAYOUT_MS = 600;
const FIRST_ITEMS = ["a", "b", "c", "d"] as const;
const ADDED_ITEMS = ["e", "f", "g"] as const;
type Item = { id: string; presses: number };

export default function GestureHandler() {
  const [current, setCurrent] = useState<Case>("buttons");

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
      {current === "buttons" && <ButtonsCase />}
      {current === "pan" && <PanCase />}
      {current === "swipe-row" && <SwipeRowCase />}
      {current === "long-press" && <LongPressCase />}
      {current === "layout" && <LayoutCase />}
    </View>
  );
}

function ButtonsCase() {
  const [presses, setPresses] = useState<Record<ButtonName, number>>({
    rect: 0,
    borderless: 0,
    pressable: 0,
    opacity: 0,
    far: 0,
  });
  const press = (name: ButtonName) => () => setPresses((counts) => ({ ...counts, [name]: counts[name] + 1 }));

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        {BUTTONS.map((name) => (
          <Text key={name} testID={`${name}-presses`} style={lab.status}>
            {name}-presses: {presses[name]}
          </Text>
        ))}
      </View>
      <ScrollView testID="buttons-scroll" contentContainerStyle={lab.content}>
        <RectButton
          testID="rect-button"
          accessible
          accessibilityRole="button"
          accessibilityLabel="Rect button"
          style={lab.button}
          onPress={press("rect")}
        >
          <Text style={lab.buttonText}>Rect button</Text>
        </RectButton>
        <BorderlessButton
          testID="borderless-button"
          accessible
          accessibilityRole="button"
          accessibilityLabel="Borderless button"
          style={[lab.button, lab.buttonMuted]}
          onPress={press("borderless")}
        >
          <Text style={lab.buttonText}>Borderless button</Text>
        </BorderlessButton>
        <GesturePressable
          testID="gesture-pressable"
          accessibilityRole="button"
          accessibilityLabel="Gesture pressable"
          style={lab.button}
          onPress={press("pressable")}
        >
          <Text style={lab.buttonText}>Gesture pressable</Text>
        </GesturePressable>
        <GestureTouchableOpacity
          testID="gesture-opacity"
          accessibilityRole="button"
          accessibilityLabel="Gesture opacity"
          style={[lab.button, lab.buttonMuted]}
          onPress={press("opacity")}
        >
          <Text style={lab.buttonText}>Gesture opacity</Text>
        </GestureTouchableOpacity>
        {FILLER_ROWS.map((row) => (
          <View key={row} style={lab.row}>
            <Text style={lab.rowText}>Filler {row}</Text>
          </View>
        ))}
        <RectButton
          testID="far-button"
          accessible
          accessibilityRole="button"
          accessibilityLabel="Far rect button"
          style={lab.button}
          onPress={press("far")}
        >
          <Text style={lab.buttonText}>Far rect button</Text>
        </RectButton>
      </ScrollView>
    </View>
  );
}

function PanCase() {
  const [dropped, setDropped] = useState<Zone>("none");
  const [drops, setDrops] = useState(0);
  const [returns, setReturns] = useState(0);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  const pan = useMemo(() => {
    const settle = (zone: Zone) => {
      setDropped(zone);
      if (zone === "none") setReturns((count) => count + 1);
      else setDrops((count) => count + 1);
    };
    return Gesture.Pan()
      .onStart(() => {
        startX.value = x.value;
        startY.value = y.value;
      })
      .onUpdate((event) => {
        x.value = startX.value + event.translationX;
        y.value = startY.value + event.translationY;
      })
      .onEnd(() => {
        const zone = zoneUnder(HOME_CENTRE_X + x.value, HOME_CENTRE_Y + y.value);
        if (zone === "none") {
          x.value = withSpring(0);
          y.value = withSpring(0);
        } else {
          const zoneCentreX = zone === "left" ? ZONE_WIDTH / 2 : BOARD_WIDTH - ZONE_WIDTH / 2;
          x.value = withTiming(zoneCentreX - HOME_CENTRE_X, { duration: SNAP_MS });
          y.value = withTiming(ZONE_TOP + ZONE_HEIGHT / 2 - HOME_CENTRE_Y, { duration: SNAP_MS });
        }
        scheduleOnRN(settle, zone);
      });
  }, [startX, startY, x, y]);

  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }],
  }));

  return (
    <View style={lab.content}>
      <View style={styles.statusLine}>
        <Text testID="dropped" style={lab.status}>
          dropped: {dropped}
        </Text>
        <Text testID="drops" style={lab.status}>
          drops: {drops}
        </Text>
        <Text testID="returns" style={lab.status}>
          returns: {returns}
        </Text>
      </View>
      <View style={styles.board}>
        <View testID="no-drop-strip" accessible accessibilityLabel="No drop strip" style={styles.strip}>
          <Text style={lab.hint}>No drop here</Text>
        </View>
        <View
          testID="drop-left"
          accessible
          accessibilityLabel="Left zone"
          style={[styles.zone, styles.zoneLeft, dropped === "left" && styles.zoneFilled]}
        >
          <Text style={lab.hint}>Left zone</Text>
        </View>
        <View
          testID="drop-right"
          accessible
          accessibilityLabel="Right zone"
          style={[styles.zone, styles.zoneRight, dropped === "right" && styles.zoneFilled]}
        >
          <Text style={lab.hint}>Right zone</Text>
        </View>
        <GestureDetector gesture={pan}>
          <Animated.View
            testID="pan-card"
            accessible
            accessibilityLabel="Pan card"
            style={[styles.card, cardStyle]}
          >
            <Text style={lab.buttonText}>Drag me</Text>
          </Animated.View>
        </GestureDetector>
      </View>
    </View>
  );
}

function SwipeRowCase() {
  const [rowPresses, setRowPresses] = useState(0);
  const [lastRow, setLastRow] = useState("none");
  const [rowAction, setRowAction] = useState("none");
  const [actionCount, setActionCount] = useState(0);
  const [openRow, setOpenRow] = useState("none");

  const act = (action: string, methods: SwipeableMethods) => {
    setRowAction(action);
    setActionCount((count) => count + 1);
    methods.close();
  };

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="row-presses" style={lab.status}>
          row-presses: {rowPresses}
        </Text>
        <Text testID="last-row" style={lab.status}>
          last-row: {lastRow}
        </Text>
        <Text testID="row-action" style={lab.status}>
          row-action: {rowAction}
        </Text>
        <Text testID="action-count" style={lab.status}>
          action-count: {actionCount}
        </Text>
        <Text testID="open-row" style={lab.status}>
          open-row: {openRow}
        </Text>
      </View>
      {SWIPE_ROWS.map((row) => {
        const id = `swipe-row-${row}`;
        return (
          <ReanimatedSwipeable
            key={row}
            overshootRight={false}
            onSwipeableOpen={() => setOpenRow(id)}
            onSwipeableClose={() => setOpenRow((open) => (open === id ? "none" : open))}
            renderRightActions={(_progress, _translation, methods) => (
              <View style={styles.actions}>
                <RectButton
                  testID={`archive-${row}`}
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={`Archive row ${row}`}
                  style={[styles.action, styles.archive]}
                  onPress={() => act(`archive-${row}`, methods)}
                >
                  <Text style={lab.buttonText}>Archive</Text>
                </RectButton>
                <RectButton
                  testID={`delete-${row}`}
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={`Delete row ${row}`}
                  style={[styles.action, styles.delete]}
                  onPress={() => act(`delete-${row}`, methods)}
                >
                  <Text style={lab.buttonText}>Delete</Text>
                </RectButton>
              </View>
            )}
          >
            <RectButton
              testID={id}
              accessible
              accessibilityRole="button"
              accessibilityLabel={`Swipe row ${row}`}
              style={lab.row}
              onPress={() => {
                setRowPresses((count) => count + 1);
                setLastRow(id);
              }}
            >
              <Text style={lab.rowText}>Swipe row {row}</Text>
            </RectButton>
          </ReanimatedSwipeable>
        );
      })}
    </View>
  );
}

function LongPressCase() {
  const [longPresses, setLongPresses] = useState(0);
  const [shortHolds, setShortHolds] = useState(0);
  const [doubleTaps, setDoubleTaps] = useState(0);
  const [singleTaps, setSingleTaps] = useState(0);

  const hold = useMemo(
    () =>
      Gesture.LongPress()
        .minDuration(HOLD_MS)
        .runOnJS(true)
        .onStart(() => setLongPresses((count) => count + 1))
        .onFinalize((_event, success) => {
          if (!success) setShortHolds((count) => count + 1);
        }),
    [],
  );

  const taps = useMemo(() => {
    const double = Gesture.Tap()
      .numberOfTaps(2)
      .runOnJS(true)
      .onStart(() => setDoubleTaps((count) => count + 1));
    const single = Gesture.Tap()
      .runOnJS(true)
      .onStart(() => setSingleTaps((count) => count + 1));
    return Gesture.Exclusive(double, single);
  }, []);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        The first tile needs a hold of {HOLD_MS} ms. The second tells a double tap from a single one.
      </Text>
      <View style={styles.statusLine}>
        <Text testID="long-presses" style={lab.status}>
          long-presses: {longPresses}
        </Text>
        <Text testID="short-holds" style={lab.status}>
          short-holds: {shortHolds}
        </Text>
      </View>
      <View style={styles.statusLine}>
        <Text testID="double-taps" style={lab.status}>
          double-taps: {doubleTaps}
        </Text>
        <Text testID="single-taps" style={lab.status}>
          single-taps: {singleTaps}
        </Text>
      </View>
      <GestureDetector gesture={hold}>
        <View testID="hold-tile" accessible accessibilityRole="button" accessibilityLabel="Hold tile" style={styles.tile}>
          <Text style={lab.buttonText}>Hold me</Text>
        </View>
      </GestureDetector>
      <GestureDetector gesture={taps}>
        <View
          testID="tap-tile"
          accessible
          accessibilityRole="button"
          accessibilityLabel="Tap tile"
          style={[styles.tile, styles.tileAlt]}
        >
          <Text style={lab.buttonText}>Tap or double tap</Text>
        </View>
      </GestureDetector>
    </View>
  );
}

function LayoutCase() {
  const [items, setItems] = useState<Item[]>(() => FIRST_ITEMS.map((id) => ({ id, presses: 0 })));
  const [added, setAdded] = useState(0);

  const next = ADDED_ITEMS[added];

  return (
    <View style={styles.fill}>
      <View style={lab.content}>
        <Text style={lab.hint}>
          Items slide in, fade out, and close the gap over {LAYOUT_MS} ms.
        </Text>
        <Text testID="item-presses" style={lab.status}>
          item-presses: {items.map((item) => `${item.id}=${item.presses}`).join(" ")}
        </Text>
        <View style={lab.line}>
          <Pressable
            testID="add-item"
            accessibilityRole="button"
            disabled={next === undefined}
            style={[lab.button, styles.fill, next === undefined && lab.buttonMuted]}
            onPress={() => {
              if (next === undefined) return;
              setItems((list) => [{ id: next, presses: 0 }, ...list]);
              setAdded((count) => count + 1);
            }}
          >
            <Text style={lab.buttonText}>Add item on top</Text>
          </Pressable>
          <Pressable
            testID="remove-b"
            accessibilityRole="button"
            style={[lab.button, lab.buttonDanger, styles.fill]}
            onPress={() => setItems((list) => list.filter((item) => item.id !== "b"))}
          >
            <Text style={lab.buttonText}>Remove item b</Text>
          </Pressable>
        </View>
      </View>
      <LayoutAnimationConfig skipEntering>
        <View>
          {items.map((item) => (
            <Animated.View
              key={item.id}
              entering={SlideInLeft.duration(LAYOUT_MS).reduceMotion(ReduceMotion.Never)}
              exiting={FadeOut.duration(LAYOUT_MS).reduceMotion(ReduceMotion.Never)}
              layout={LinearTransition.duration(LAYOUT_MS).reduceMotion(ReduceMotion.Never)}
            >
              <Pressable
                testID={`layout-item-${item.id}`}
                accessibilityRole="button"
                style={lab.row}
                onPress={() =>
                  setItems((list) =>
                    list.map((entry) => (entry.id === item.id ? { ...entry, presses: entry.presses + 1 } : entry)),
                  )
                }
              >
                <Text style={lab.rowText}>Item {item.id}</Text>
              </Pressable>
            </Animated.View>
          ))}
        </View>
      </LayoutAnimationConfig>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  statuses: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 12,
    rowGap: 2,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  statusLine: { flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 2 },
  board: {
    alignSelf: "center",
    width: BOARD_WIDTH,
    height: BOARD_HEIGHT,
  },
  card: {
    position: "absolute",
    top: 0,
    left: (BOARD_WIDTH - CARD_WIDTH) / 2,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  strip: {
    position: "absolute",
    top: STRIP_TOP,
    left: 0,
    width: BOARD_WIDTH,
    height: STRIP_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#f3f4f6",
  },
  zone: {
    position: "absolute",
    top: ZONE_TOP,
    width: ZONE_WIDTH,
    height: ZONE_HEIGHT,
    padding: 8,
    alignItems: "center",
    justifyContent: "flex-end",
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: "#9ca3af",
    borderRadius: 8,
  },
  zoneLeft: { left: 0 },
  zoneRight: { right: 0 },
  zoneFilled: { borderColor: "#16a34a", backgroundColor: "#dcfce7" },
  actions: { flexDirection: "row", width: ACTION_WIDTH * 2 },
  action: {
    width: ACTION_WIDTH,
    height: ROW_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
  },
  archive: { backgroundColor: "#2563eb" },
  delete: { backgroundColor: "#dc2626" },
  tile: {
    height: 96,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    backgroundColor: "#2563eb",
  },
  tileAlt: { backgroundColor: "#7c3aed" },
});
