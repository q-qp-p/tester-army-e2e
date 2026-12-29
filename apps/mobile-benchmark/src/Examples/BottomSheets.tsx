import BottomSheet, {
  BottomSheetBackdrop,
  type BottomSheetBackdropProps,
  BottomSheetFlatList,
  BottomSheetModal,
  BottomSheetModalProvider,
  BottomSheetTextInput,
  BottomSheetView,
  TouchableOpacity as SheetTouchable,
} from "@gorhom/bottom-sheet";
import { useCallback, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["modal", "persistent", "scroll", "input", "stack"] as const;
type Case = (typeof CASES)[number];

const PERSISTENT_SNAPS = ["15%", "50%", "90%"];
const UNDER_ROWS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

const MODAL_SNAPS = ["40%"];
const OPTIONS = ["alpha", "beta", "gamma"] as const;

const LIST_SNAPS = ["40%", "80%"];
const LIST_ROWS = Array.from({ length: 60 }, (_, index) => index + 1);

const INPUT_SNAPS = ["40%"];

const FIRST_SNAPS = ["60%"];
const SECOND_SNAPS = ["30%"];

export default function BottomSheets() {
  const [current, setCurrent] = useState<Case>("modal");

  return (
    <BottomSheetModalProvider>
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
        {current === "modal" && <ModalCase />}
        {current === "persistent" && <PersistentCase />}
        {current === "scroll" && <ScrollCase />}
        {current === "input" && <InputCase />}
        {current === "stack" && <StackCase />}
      </View>
    </BottomSheetModalProvider>
  );
}

function SheetHandle() {
  return (
    <View
      testID="sheet-handle"
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Sheet handle"
      style={styles.handle}
    >
      <View style={styles.grip} />
    </View>
  );
}

function PersistentCase() {
  const [rowPressed, setRowPressed] = useState("none");
  const [coveredPresses, setCoveredPresses] = useState(0);
  const [sheetPresses, setSheetPresses] = useState(0);
  const [sheetIndex, setSheetIndex] = useState(0);
  const sheetTop = useSharedValue(Number.MAX_SAFE_INTEGER);
  const centres = useRef(new Map<number, number>());

  const pressRow = (row: number) => {
    const centre = centres.current.get(row);
    if (centre !== undefined && centre > sheetTop.value) setCoveredPresses((count) => count + 1);
    else setRowPressed(`under-row-${row}`);
  };

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {rowPressed}
        </Text>
        <Text testID="covered-presses" style={lab.status}>
          covered-presses: {coveredPresses}
        </Text>
        <Text testID="sheet-presses" style={lab.status}>
          sheet-presses: {sheetPresses}
        </Text>
        <Text testID="sheet-index" style={lab.status}>
          sheet-index: {sheetIndex}
        </Text>
      </View>
      <View style={styles.fill}>
        {UNDER_ROWS.map((row) => (
          <TouchableOpacity
            key={row}
            testID={`under-row-${row}`}
            accessibilityRole="button"
            style={styles.underRow}
            onLayout={({ nativeEvent: { layout } }) => centres.current.set(row, layout.y + layout.height / 2)}
            onPress={() => pressRow(row)}
          >
            <Text style={lab.rowText}>Under row {row}</Text>
          </TouchableOpacity>
        ))}
        <BottomSheet
          index={0}
          snapPoints={PERSISTENT_SNAPS}
          enableDynamicSizing={false}
          animatedPosition={sheetTop}
          handleComponent={SheetHandle}
          backgroundStyle={styles.sheetBackground}
          onChange={(index) => setSheetIndex(index)}
        >
          <BottomSheetView style={styles.fill}>
            <Pressable
              testID="sheet-body"
              accessibilityLabel="Sheet body"
              style={styles.sheetPad}
              onPressIn={() => setSheetPresses((count) => count + 1)}
            >
              <Text style={lab.hint}>Sheet body</Text>
            </Pressable>
          </BottomSheetView>
        </BottomSheet>
      </View>
    </View>
  );
}

function ModalCase() {
  const insets = useSafeAreaInsets();
  const modal = useRef<BottomSheetModal>(null);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState("none");
  const [backdropCloses, setBackdropCloses] = useState(0);
  const [underPresses, setUnderPresses] = useState(0);

  const backdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        pressBehavior="close"
        onPress={() => setBackdropCloses((count) => count + 1)}
      />
    ),
    [],
  );

  return (
    <View style={lab.content}>
      <View style={styles.statusLine}>
        <Text testID="modal-open" style={lab.status}>
          modal-open: {open ? "yes" : "no"}
        </Text>
        <Text testID="chosen" style={lab.status}>
          chosen: {chosen}
        </Text>
        <Text testID="backdrop-closes" style={lab.status}>
          backdrop-closes: {backdropCloses}
        </Text>
        <Text testID="under-presses" style={lab.status}>
          under-presses: {underPresses}
        </Text>
      </View>
      <TouchableOpacity
        testID="open-modal-sheet"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => modal.current?.present()}
      >
        <Text style={lab.buttonText}>Open modal sheet</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="under-backdrop"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setUnderPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Under the backdrop</Text>
      </TouchableOpacity>
      <BottomSheetModal
        ref={modal}
        snapPoints={MODAL_SNAPS}
        enableDynamicSizing={false}
        backdropComponent={backdrop}
        backgroundStyle={styles.sheetBackground}
        onChange={(index) => setOpen(index >= 0)}
        onDismiss={() => setOpen(false)}
      >
        <BottomSheetView style={[styles.sheetContent, { paddingBottom: insets.bottom + 12 }]}>
          <Text style={lab.heading}>Choose an option</Text>
          {OPTIONS.map((option) => (
            <SheetTouchable
              key={option}
              testID={`sheet-option-${option}`}
              accessibilityRole="button"
              style={lab.button}
              onPress={() => {
                setChosen(option);
                modal.current?.dismiss();
              }}
            >
              <Text style={lab.buttonText}>Option {option}</Text>
            </SheetTouchable>
          ))}
        </BottomSheetView>
      </BottomSheetModal>
    </View>
  );
}

function ScrollCase() {
  const [listPressed, setListPressed] = useState("none");
  const [listPresses, setListPresses] = useState(0);
  const [sheetIndex, setSheetIndex] = useState(1);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="list-pressed" style={lab.status}>
          list-pressed: {listPressed}
        </Text>
        <Text testID="list-presses" style={lab.status}>
          list-presses: {listPresses}
        </Text>
        <Text testID="list-sheet-index" style={lab.status}>
          list-sheet-index: {sheetIndex}
        </Text>
      </View>
      <View style={styles.fill}>
        <BottomSheet
          index={1}
          snapPoints={LIST_SNAPS}
          enableDynamicSizing={false}
          handleComponent={SheetHandle}
          backgroundStyle={styles.sheetBackground}
          onChange={(index) => setSheetIndex(index)}
        >
          <BottomSheetFlatList
            testID="sheet-list"
            data={LIST_ROWS}
            keyExtractor={(row: number) => String(row)}
            renderItem={({ item: row }: { item: number }) => (
              <SheetTouchable
                testID={`list-row-${row}`}
                accessibilityRole="button"
                style={lab.row}
                onPress={() => {
                  setListPressed(`list-row-${row}`);
                  setListPresses((count) => count + 1);
                }}
              >
                <Text style={lab.rowText}>List row {row}</Text>
              </SheetTouchable>
            )}
            getItemLayout={(_data: unknown, index: number) => ({
              length: ROW_HEIGHT,
              offset: ROW_HEIGHT * index,
              index,
            })}
          />
        </BottomSheet>
      </View>
    </View>
  );
}

function InputCase() {
  const insets = useSafeAreaInsets();
  const [note, setNote] = useState("");
  const [submitted, setSubmitted] = useState("none");
  const [submitCount, setSubmitCount] = useState(0);
  const [emptySubmits, setEmptySubmits] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="submitted" style={lab.status}>
          submitted: {submitted}
        </Text>
        <Text testID="submit-count" style={lab.status}>
          submit-count: {submitCount}
        </Text>
        <Text testID="empty-submits" style={lab.status}>
          empty-submits: {emptySubmits}
        </Text>
      </View>
      <View style={styles.fill}>
        <BottomSheet
          index={0}
          snapPoints={INPUT_SNAPS}
          enableDynamicSizing={false}
          keyboardBehavior="interactive"
          keyboardBlurBehavior="restore"
          handleComponent={SheetHandle}
          backgroundStyle={styles.sheetBackground}
        >
          <BottomSheetView style={[styles.sheetContent, { paddingBottom: insets.bottom + 12 }]}>
            <Text style={lab.heading}>Leave a note</Text>
            <BottomSheetTextInput
              testID="sheet-input"
              accessibilityLabel="Sheet note"
              placeholder="Type a note"
              autoCapitalize="none"
              autoCorrect={false}
              style={lab.input}
              value={note}
              onChangeText={setNote}
            />
            <SheetTouchable
              testID="sheet-submit"
              accessibilityRole="button"
              style={lab.button}
              onPress={() => {
                if (note === "") {
                  setEmptySubmits((count) => count + 1);
                  return;
                }
                setSubmitted(note);
                setSubmitCount((count) => count + 1);
              }}
            >
              <Text style={lab.buttonText}>Submit note</Text>
            </SheetTouchable>
          </BottomSheetView>
        </BottomSheet>
      </View>
    </View>
  );
}

function StackCase() {
  const insets = useSafeAreaInsets();
  const first = useRef<BottomSheetModal>(null);
  const second = useRef<BottomSheetModal>(null);
  const [firstOpen, setFirstOpen] = useState(false);
  const [secondOpen, setSecondOpen] = useState(false);
  const [firstConfirms, setFirstConfirms] = useState(0);
  const [secondConfirms, setSecondConfirms] = useState(0);

  return (
    <View style={lab.content}>
      <View style={styles.statusLine}>
        <Text testID="first-open" style={lab.status}>
          first-open: {firstOpen ? "yes" : "no"}
        </Text>
        <Text testID="second-open" style={lab.status}>
          second-open: {secondOpen ? "yes" : "no"}
        </Text>
        <Text testID="first-confirms" style={lab.status}>
          first-confirms: {firstConfirms}
        </Text>
        <Text testID="second-confirms" style={lab.status}>
          second-confirms: {secondConfirms}
        </Text>
      </View>
      <TouchableOpacity
        testID="open-first-sheet"
        accessibilityRole="button"
        style={lab.button}
        onPress={() => first.current?.present()}
      >
        <Text style={lab.buttonText}>Open first sheet</Text>
      </TouchableOpacity>
      <BottomSheetModal
        ref={first}
        snapPoints={FIRST_SNAPS}
        enableDynamicSizing={false}
        enablePanDownToClose={false}
        backgroundStyle={styles.sheetBackground}
        onChange={(index) => setFirstOpen(index >= 0)}
        onDismiss={() => setFirstOpen(false)}
      >
        <BottomSheetView style={styles.sheetContent}>
          <Text style={lab.heading}>First sheet</Text>
          <SheetTouchable
            testID="open-second-sheet"
            accessibilityRole="button"
            style={lab.button}
            onPress={() => second.current?.present()}
          >
            <Text style={lab.buttonText}>Open second sheet</Text>
          </SheetTouchable>
          <SheetTouchable
            testID="first-confirm"
            accessibilityRole="button"
            style={[lab.button, lab.buttonMuted]}
            onPress={() => setFirstConfirms((count) => count + 1)}
          >
            <Text style={lab.buttonText}>Confirm first</Text>
          </SheetTouchable>
        </BottomSheetView>
      </BottomSheetModal>
      <BottomSheetModal
        ref={second}
        stackBehavior="push"
        snapPoints={SECOND_SNAPS}
        enableDynamicSizing={false}
        enablePanDownToClose={false}
        backgroundStyle={styles.secondBackground}
        onChange={(index) => setSecondOpen(index >= 0)}
        onDismiss={() => setSecondOpen(false)}
      >
        <BottomSheetView style={[styles.sheetContent, { paddingBottom: insets.bottom + 12 }]}>
          <Text style={lab.heading}>Second sheet</Text>
          <View style={lab.line}>
            <SheetTouchable
              testID="second-confirm"
              accessibilityRole="button"
              style={lab.button}
              onPress={() => setSecondConfirms((count) => count + 1)}
            >
              <Text style={lab.buttonText}>Confirm second</Text>
            </SheetTouchable>
            <SheetTouchable
              testID="close-second-sheet"
              accessibilityRole="button"
              style={[lab.button, lab.buttonDanger]}
              onPress={() => second.current?.dismiss()}
            >
              <Text style={lab.buttonText}>Close second</Text>
            </SheetTouchable>
          </View>
        </BottomSheetView>
      </BottomSheetModal>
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
  underRow: {
    flex: 1,
    paddingHorizontal: 16,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  handle: { height: 32, alignItems: "center", justifyContent: "center" },
  grip: { width: 44, height: 5, borderRadius: 3, backgroundColor: "#9ca3af" },
  sheetBackground: { backgroundColor: "#e5e7eb" },
  secondBackground: { backgroundColor: "#fde68a" },
  sheetPad: { flex: 1, alignItems: "center", paddingTop: 4 },
  sheetContent: { flex: 1, paddingHorizontal: 16, gap: 12 },
});
