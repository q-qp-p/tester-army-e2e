import { type Dispatch, memo, type SetStateAction, useEffect, useReducer, useRef, useState } from "react";
import { Animated, PanResponder, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["drop", "reorder", "slider", "swipe-row"] as const;
type Case = (typeof CASES)[number];

const DRAG_SLOP = 10;

const CHIP_WIDTH = 120;
const CHIP_HEIGHT = 56;
const ZONE_OFFSET = 220;
const ZONE_WIDTH = 240;
const ZONE_HEIGHT = 120;
const CHIP_HOME = { x: 0, y: 0 };
const CHIP_DROPPED = { x: 0, y: ZONE_OFFSET + (ZONE_HEIGHT - CHIP_HEIGHT) / 2 };

const chipCentreInZone = (dx: number, dy: number) =>
  Math.abs(dx) <= ZONE_WIDTH / 2 &&
  dy >= ZONE_OFFSET - CHIP_HEIGHT / 2 &&
  dy <= ZONE_OFFSET + ZONE_HEIGHT - CHIP_HEIGHT / 2;

const FRUITS = ["apple", "banana", "cherry", "date", "elder"] as const;
type Fruit = (typeof FRUITS)[number];
const HOLD_MS = 300;

type Picked = { name: Fruit; from: number; dy: number };
type ReorderState = { order: readonly Fruit[]; picked: Picked | null; earlyDrags: number };
type ReorderAction =
  | { type: "pick"; name: Fruit }
  | { type: "move"; dy: number }
  | { type: "drop" }
  | { type: "early" };

const lastSlot = FRUITS.length - 1;

const slotOf = (picked: Picked) =>
  Math.min(lastSlot, Math.max(0, picked.from + Math.round(picked.dy / ROW_HEIGHT)));

function arranged(order: readonly Fruit[], picked: Picked | null): readonly Fruit[] {
  if (picked === null) return order;
  const next = order.filter((name) => name !== picked.name);
  next.splice(slotOf(picked), 0, picked.name);
  return next;
}

function reorder(state: ReorderState, action: ReorderAction): ReorderState {
  switch (action.type) {
    case "pick":
      return { ...state, picked: { name: action.name, from: state.order.indexOf(action.name), dy: 0 } };
    case "move":
      return state.picked === null ? state : { ...state, picked: { ...state.picked, dy: action.dy } };
    case "drop":
      return { ...state, order: arranged(state.order, state.picked), picked: null };
    case "early":
      return { ...state, earlyDrags: state.earlyDrags + 1 };
  }
}

const TRACK = 280;
const THUMB = 28;
const VOLUME_STEP = 10;

const clampVolume = (value: number) => Math.min(100, Math.max(0, Math.round(value)));

const MAIL_ROWS = Array.from({ length: 12 }, (_, index) => index + 1);
const ACTION_WIDTH = 88;
const SWIPE_SLOP = 6;
const OPEN_DISTANCE = 80;
const CLOSE_DISTANCE = 40;

export default function DragAndDrop() {
  const [current, setCurrent] = useState<Case>("drop");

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
      {current === "drop" && <DropCase />}
      {current === "reorder" && <ReorderCase />}
      {current === "slider" && <SliderCase />}
      {current === "swipe-row" && <SwipeRowCase />}
    </View>
  );
}

function DropCase() {
  const [status, setStatus] = useState("waiting");
  const [missed, setMissed] = useState(0);
  const pan = useRef(new Animated.ValueXY()).current;
  const dropped = useRef(false);

  useEffect(() => () => pan.stopAnimation(), [pan]);

  const miss = () => {
    setMissed((count) => count + 1);
    Animated.spring(pan, { toValue: CHIP_HOME, useNativeDriver: false }).start();
  };

  const responder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_event, gesture) =>
        !dropped.current && Math.hypot(gesture.dx, gesture.dy) > DRAG_SLOP,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => pan.stopAnimation(),
      onPanResponderMove: Animated.event([null, { dx: pan.x, dy: pan.y }], { useNativeDriver: false }),
      onPanResponderRelease: (_event, gesture) => {
        if (!chipCentreInZone(gesture.dx, gesture.dy)) {
          miss();
          return;
        }
        dropped.current = true;
        pan.setValue(CHIP_DROPPED);
        setStatus("dropped");
      },
      onPanResponderTerminate: miss,
    }),
  ).current;

  return (
    <View style={lab.content}>
      <Text testID="drop-status" style={lab.status}>
        drop-status: {status}
      </Text>
      <Text testID="missed-drops" style={lab.status}>
        missed-drops: {missed}
      </Text>
      <View style={styles.board}>
        <Animated.View
          testID="drag-chip"
          style={[styles.chip, { transform: pan.getTranslateTransform() }]}
          {...responder.panHandlers}
        >
          <Text style={lab.buttonText}>Drag me</Text>
        </Animated.View>
        <View testID="drop-zone" style={[styles.dropZone, status === "dropped" && styles.dropZoneFilled]}>
          <Text style={lab.hint}>Drop here</Text>
        </View>
      </View>
    </View>
  );
}

function ReorderCase() {
  const [state, dispatch] = useReducer(reorder, { order: FRUITS, picked: null, earlyDrags: 0 });
  const { picked } = state;
  const shown = arranged(state.order, picked);

  return (
    <View style={lab.content}>
      <Text testID="order" style={lab.status}>
        order: {state.order.join(",")}
      </Text>
      <Text testID="early-drags" style={lab.status}>
        early-drags: {state.earlyDrags}
      </Text>
      <Text style={lab.hint}>Hold a handle for 300 ms, then drag the row.</Text>
      <View style={styles.reorderList}>
        {FRUITS.map((name) => {
          const lifted = picked !== null && picked.name === name;
          const top = lifted
            ? Math.min(lastSlot * ROW_HEIGHT, Math.max(0, picked.from * ROW_HEIGHT + picked.dy))
            : shown.indexOf(name) * ROW_HEIGHT;
          return (
            <View
              key={name}
              testID={`reorder-row-${name}`}
              style={[lab.row, styles.reorderRow, { top }, lifted && styles.reorderRowLifted]}
            >
              <Text style={lab.rowText}>{name}</Text>
              <ReorderHandle name={name} dispatch={dispatch} />
            </View>
          );
        })}
      </View>
    </View>
  );
}

const ReorderHandle = memo(function ReorderHandle({
  name,
  dispatch,
}: {
  name: Fruit;
  dispatch: Dispatch<ReorderAction>;
}) {
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const phase = useRef<"idle" | "holding" | "picked">("idle");

  const cancelHold = () => {
    if (hold.current !== null) clearTimeout(hold.current);
    hold.current = null;
  };

  useEffect(() => cancelHold, []);

  const finish = () => {
    cancelHold();
    if (phase.current === "picked") dispatch({ type: "drop" });
    phase.current = "idle";
  };

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        phase.current = "holding";
        hold.current = setTimeout(() => {
          hold.current = null;
          phase.current = "picked";
          dispatch({ type: "pick", name });
        }, HOLD_MS);
      },
      onPanResponderMove: (_event, gesture) => {
        if (phase.current === "picked") {
          dispatch({ type: "move", dy: gesture.dy });
          return;
        }
        if (phase.current === "holding" && Math.hypot(gesture.dx, gesture.dy) > DRAG_SLOP) {
          cancelHold();
          phase.current = "idle";
          dispatch({ type: "early" });
        }
      },
      onPanResponderRelease: finish,
      onPanResponderTerminate: finish,
    }),
  ).current;

  return (
    <View
      testID={`handle-${name}`}
      accessibilityLabel={`Reorder ${name}`}
      style={styles.handle}
      {...responder.panHandlers}
    >
      <Text style={styles.handleText}>::</Text>
    </View>
  );
});

function SliderCase() {
  const [volume, setVolume] = useState(30);
  const grabbedAt = useRef(0);

  const step = (delta: number) => setVolume((current) => clampVolume(current + delta));

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        grabbedAt.current = event.nativeEvent.locationX;
        setVolume(clampVolume((grabbedAt.current / TRACK) * 100));
      },
      onPanResponderMove: (_event, gesture) => {
        setVolume(clampVolume(((grabbedAt.current + gesture.dx) / TRACK) * 100));
      },
    }),
  ).current;

  return (
    <View style={lab.content}>
      <Text testID="volume" style={lab.status}>
        volume: {volume}
      </Text>
      <View style={styles.slider}>
        <View
          testID="volume-slider"
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Volume"
          accessibilityValue={{ min: 0, max: 100, now: volume }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === "increment") step(VOLUME_STEP);
            if (event.nativeEvent.actionName === "decrement") step(-VOLUME_STEP);
          }}
          style={[StyleSheet.absoluteFill, styles.sliderTrack]}
          {...responder.panHandlers}
        >
          <View pointerEvents="none" style={styles.sliderRail} />
        </View>
        <View
          testID="volume-thumb"
          pointerEvents="none"
          style={[styles.sliderThumb, { left: (volume / 100) * TRACK - THUMB / 2 }]}
        />
      </View>
      <View style={lab.line}>
        <TouchableOpacity
          testID="volume-down"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => step(-VOLUME_STEP)}
        >
          <Text style={lab.buttonText}>Volume down</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="volume-up"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => step(VOLUME_STEP)}
        >
          <Text style={lab.buttonText}>Volume up</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function SwipeRowCase() {
  const [rows, setRows] = useState(MAIL_ROWS);
  const [opened, setOpened] = useState("none");
  const [revealed, setRevealed] = useState<number | null>(null);
  const [swiping, setSwiping] = useState(false);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="rows-left" style={lab.status}>
          rows-left: {rows.length}
        </Text>
        <Text testID="row-opened" style={lab.status}>
          row-opened: {opened}
        </Text>
      </View>
      <ScrollView testID="mail-list" style={styles.fill} scrollEnabled={!swiping}>
        {rows.map((row) => (
          <MailRow
            key={row}
            row={row}
            revealed={revealed === row}
            setRevealed={setRevealed}
            setSwiping={setSwiping}
            onOpen={() => {
              setOpened(`mail-row-${row}`);
              setRevealed(null);
            }}
            onDelete={() => {
              setRows((left) => left.filter((item) => item !== row));
              setRevealed(null);
            }}
          />
        ))}
      </ScrollView>
    </View>
  );
}

function MailRow({
  row,
  revealed,
  setRevealed,
  setSwiping,
  onOpen,
  onDelete,
}: {
  row: number;
  revealed: boolean;
  setRevealed: Dispatch<SetStateAction<number | null>>;
  setSwiping: Dispatch<SetStateAction<boolean>>;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const [drag, setDrag] = useState(0);

  const responder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_event, gesture) =>
        Math.abs(gesture.dx) > SWIPE_SLOP && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 2,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => setSwiping(true),
      onPanResponderMove: (_event, gesture) => setDrag(gesture.dx),
      onPanResponderRelease: (_event, gesture) => {
        setDrag(0);
        setSwiping(false);
        if (gesture.dx < -OPEN_DISTANCE) setRevealed(row);
        else if (gesture.dx > CLOSE_DISTANCE) setRevealed((open) => (open === row ? null : open));
      },
      onPanResponderTerminate: () => {
        setDrag(0);
        setSwiping(false);
      },
    }),
  ).current;

  const offset = Math.min(0, Math.max(-ACTION_WIDTH, (revealed ? -ACTION_WIDTH : 0) + drag));

  return (
    <View style={styles.mailSlot}>
      {revealed && (
        <Pressable
          testID={`delete-${row}`}
          accessibilityRole="button"
          style={styles.deleteButton}
          onPress={onDelete}
        >
          <Text style={lab.buttonText}>Delete</Text>
        </Pressable>
      )}
      <View style={{ transform: [{ translateX: offset }] }} {...responder.panHandlers}>
        <Pressable testID={`mail-row-${row}`} accessibilityRole="button" style={lab.row} onPress={onOpen}>
          <Text style={lab.rowText}>Mail {row}</Text>
        </Pressable>
      </View>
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
  board: { alignItems: "center" },
  chip: {
    zIndex: 1,
    width: CHIP_WIDTH,
    height: CHIP_HEIGHT,
    borderRadius: 8,
    backgroundColor: "#2563eb",
    alignItems: "center",
    justifyContent: "center",
  },
  dropZone: {
    width: ZONE_WIDTH,
    height: ZONE_HEIGHT,
    marginTop: ZONE_OFFSET - CHIP_HEIGHT,
    padding: 8,
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: "#9ca3af",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "flex-end",
  },
  dropZoneFilled: { borderColor: "#16a34a", backgroundColor: "#dcfce7" },
  reorderList: { height: ROW_HEIGHT * FRUITS.length },
  reorderRow: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingRight: 0,
  },
  reorderRowLifted: { zIndex: 1, backgroundColor: "#dfe8f6" },
  handle: {
    width: ROW_HEIGHT,
    height: ROW_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
  },
  handleText: { fontSize: 20, fontWeight: "700", color: "#6b7280" },
  slider: { alignSelf: "center", width: TRACK, height: 44, marginVertical: 8 },
  sliderTrack: { justifyContent: "center" },
  sliderRail: { height: 4, borderRadius: 2, backgroundColor: "#9ca3af" },
  sliderThumb: {
    position: "absolute",
    top: (44 - THUMB) / 2,
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    backgroundColor: "#2563eb",
  },
  mailSlot: { height: ROW_HEIGHT, overflow: "hidden" },
  deleteButton: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: ACTION_WIDTH,
    backgroundColor: "#dc2626",
    alignItems: "center",
    justifyContent: "center",
  },
});
