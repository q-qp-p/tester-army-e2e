import { useNavigation, usePreventRemove } from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationProp,
} from "@react-navigation/native-stack";
import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab } from "./labStyles";

const CASES = ["sheet", "modals", "search", "guard", "back"] as const;
type Case = (typeof CASES)[number];

const MODALS = [
  { kind: "modal", route: "Modal" },
  { kind: "full-screen-modal", route: "FullScreenModal" },
  { kind: "transparent-modal", route: "TransparentModal" },
] as const;
type ModalKind = (typeof MODALS)[number]["kind"];

const SHEET_DETENTS = [0.4, 0.9];
const EDGE_WIDTH = 40;
const COLORS = ["Amber", "Blue", "Coral", "Green", "Ivory", "Olive", "Plum", "Teal"];
const ANIMALS = ["Bear", "Crane", "Fox", "Heron", "Lynx"];
const CATALOG = COLORS.flatMap((color) => ANIMALS.map((animal) => `${color} ${animal}`));

type Routes = {
  Lab: undefined;
  Sheet: undefined;
  Modal: undefined;
  FullScreenModal: undefined;
  TransparentModal: undefined;
  Catalog: undefined;
  Guard: undefined;
  Detail: undefined;
};
type Navigation = NativeStackNavigationProp<Routes>;

type Results = {
  sheetOpen: boolean;
  sheetDetent: number;
  sheetResult: "none" | "confirmed" | "low-action" | "dismissed";
  behindPresses: number;
  lastClosed: "none" | ModalKind;
  modalCloses: number;
  underPresses: number;
  backdropPresses: number;
  rowPressed: string;
  headerAction: string;
  guardResult: "none" | "discarded";
  guardPrompts: number;
  leftByHeader: number;
  leftBySystem: number;
  leftBySwipe: number;
};

const INITIAL: Results = {
  sheetOpen: false,
  sheetDetent: 0,
  sheetResult: "none",
  behindPresses: 0,
  lastClosed: "none",
  modalCloses: 0,
  underPresses: 0,
  backdropPresses: 0,
  rowPressed: "none",
  headerAction: "none",
  guardResult: "none",
  guardPrompts: 0,
  leftByHeader: 0,
  leftBySystem: 0,
  leftBySwipe: 0,
};

const ResultsContext = createContext<[Results, Dispatch<SetStateAction<Results>>]>([
  INITIAL,
  () => {},
]);

const Stack = createNativeStackNavigator<Routes>();

export default function StackPresentations() {
  const state = useState(INITIAL);

  return (
    <ResultsContext.Provider value={state}>
      <Stack.Navigator>
        <Stack.Screen name="Lab" component={LabScreen} options={{ title: "Stack Presentations" }} />
        <Stack.Screen
          name="Sheet"
          component={SheetScreen}
          options={{
            presentation: "formSheet",
            headerShown: false,
            sheetAllowedDetents: SHEET_DETENTS,
            sheetGrabberVisible: true,
          }}
        />
        <Stack.Screen
          name="Modal"
          component={ModalScreen}
          options={{ presentation: "modal", headerShown: false }}
        />
        <Stack.Screen
          name="FullScreenModal"
          component={FullScreenModalScreen}
          options={{ presentation: "fullScreenModal", headerShown: false }}
        />
        <Stack.Screen
          name="TransparentModal"
          component={TransparentModalScreen}
          options={{ presentation: "transparentModal", headerShown: false, animation: "fade" }}
        />
        <Stack.Screen name="Catalog" component={CatalogScreen} />
        <Stack.Screen name="Guard" component={GuardScreen} options={{ title: "Edit note" }} />
        <Stack.Screen name="Detail" component={DetailScreen} />
      </Stack.Navigator>
    </ResultsContext.Provider>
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
    <TouchableOpacity testID={id} accessibilityRole="button" style={lab.button} onPress={onPress}>
      <Text style={lab.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function LabScreen() {
  const navigation = useNavigation<Navigation>();
  const [results, setResults] = useContext(ResultsContext);
  const [active, setActive] = useState<Case>("sheet");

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
      {active === "sheet" && (
        <View style={lab.content}>
          <Text style={lab.hint}>
            The form sheet rests at 40% and 90% of the screen, over the counted button.
          </Text>
          <Status id="sheet-result" value={results.sheetResult} />
          <Status id="behind-presses" value={results.behindPresses} />
          <LabButton id="open-sheet" label="Open form sheet" onPress={() => navigation.navigate("Sheet")} />
          <TouchableOpacity
            testID="behind-button"
            accessibilityRole="button"
            style={[lab.button, lab.buttonMuted]}
            onPress={() => setResults((now) => ({ ...now, behindPresses: now.behindPresses + 1 }))}
          >
            <Text style={lab.buttonText}>Behind the sheet</Text>
          </TouchableOpacity>
        </View>
      )}
      {active === "modals" && (
        <View style={lab.content}>
          <Text style={lab.hint}>Each presentation closes with its own button and reports back.</Text>
          <Status id="last-closed" value={results.lastClosed} />
          <Status id="modal-closes" value={results.modalCloses} />
          <Status id="under-presses" value={results.underPresses} />
          {MODALS.map(({ kind, route }) => (
            <LabButton
              key={kind}
              id={`open-${kind}`}
              label={`Open ${kind}`}
              onPress={() => navigation.navigate(route)}
            />
          ))}
          <TouchableOpacity
            testID="under-button"
            accessibilityRole="button"
            style={[lab.button, lab.buttonMuted]}
            onPress={() => setResults((now) => ({ ...now, underPresses: now.underPresses + 1 }))}
          >
            <Text style={lab.buttonText}>Under the modal</Text>
          </TouchableOpacity>
        </View>
      )}
      {active === "search" && (
        <View style={lab.content}>
          <Text style={lab.hint}>A list of 40 rows under a large title, a search bar, and header buttons.</Text>
          <Status id="row-pressed" value={results.rowPressed} />
          <Status id="header-action" value={results.headerAction} />
          <LabButton id="open-catalog" label="Open catalog" onPress={() => navigation.navigate("Catalog")} />
        </View>
      )}
      {active === "guard" && (
        <View style={lab.content}>
          <Text style={lab.hint}>The form asks before it lets unsaved text go.</Text>
          <Status id="guard-result" value={results.guardResult} />
          <Status id="guard-prompts" value={results.guardPrompts} />
          <LabButton id="open-guard" label="Open form" onPress={() => navigation.navigate("Guard")} />
        </View>
      )}
      {active === "back" && (
        <View style={lab.content}>
          <Text style={lab.hint}>Counts how the pushed screen was left.</Text>
          <Status id="left-by-header" value={results.leftByHeader} />
          <Status id="left-by-system" value={results.leftBySystem} />
          <Status id="left-by-swipe" value={results.leftBySwipe} />
          <LabButton id="open-detail" label="Open detail" onPress={() => navigation.navigate("Detail")} />
        </View>
      )}
    </View>
  );
}

function SheetScreen() {
  const navigation = useNavigation<Navigation>();
  const { height } = useWindowDimensions();
  const [results, setResults] = useContext(ResultsContext);
  const chosen = useRef(false);
  const [shown, setShown] = useState(false);

  useEffect(
    () =>
      navigation.addListener("transitionEnd", (event) => {
        if (!event.data.closing) setShown(true);
      }),
    [navigation],
  );

  useEffect(() => {
    setResults((now) => ({ ...now, sheetOpen: true, sheetDetent: 0, sheetResult: "none" }));
    return () =>
      setResults((now) => ({
        ...now,
        sheetOpen: false,
        sheetResult: chosen.current ? now.sheetResult : "dismissed",
      }));
  }, [setResults]);

  useEffect(
    () =>
      navigation.addListener("sheetDetentChange", (event) => {
        if (event.data.stable) setResults((now) => ({ ...now, sheetDetent: event.data.index }));
      }),
    [navigation, setResults],
  );

  const choose = (sheetResult: "confirmed" | "low-action") => {
    chosen.current = true;
    setResults((now) => ({ ...now, sheetResult }));
    navigation.goBack();
  };

  return (
    <View style={styles.sheet}>
      <Text testID="sheet-title" style={lab.heading}>
        Form sheet
      </Text>
      <Status id="sheet-shown" value={shown ? "yes" : "no"} />
      <Status id="sheet-detent" value={results.sheetDetent} />
      <Status id="sheet-behind-presses" value={results.behindPresses} />
      <LabButton id="sheet-confirm" label="Confirm" onPress={() => choose("confirmed")} />
      <View style={[styles.sheetLow, { top: height * 0.55 }]}>
        <LabButton id="sheet-low-action" label="Below the fold" onPress={() => choose("low-action")} />
      </View>
    </View>
  );
}

function useCloseModal(kind: ModalKind) {
  const navigation = useNavigation<Navigation>();
  const [, setResults] = useContext(ResultsContext);

  return () => {
    setResults((now) => ({ ...now, lastClosed: kind, modalCloses: now.modalCloses + 1 }));
    navigation.goBack();
  };
}

function OpaqueModal({ kind }: { kind: ModalKind }) {
  const insets = useSafeAreaInsets();
  const close = useCloseModal(kind);

  return (
    <View style={[lab.screen, lab.content, { paddingTop: insets.top + 12 }]}>
      <Status id="presented" value={kind} />
      <LabButton id={`close-${kind}`} label={`Close ${kind}`} onPress={close} />
    </View>
  );
}

function ModalScreen() {
  return <OpaqueModal kind="modal" />;
}

function FullScreenModalScreen() {
  return <OpaqueModal kind="full-screen-modal" />;
}

function TransparentModalScreen() {
  const insets = useSafeAreaInsets();
  const [results, setResults] = useContext(ResultsContext);
  const close = useCloseModal("transparent-modal");

  return (
    <View style={styles.transparentRoot}>
      <Pressable
        testID="modal-backdrop"
        accessibilityLabel="Modal backdrop"
        style={StyleSheet.absoluteFill}
        onPressIn={() => setResults((now) => ({ ...now, backdropPresses: now.backdropPresses + 1 }))}
      />
      <View style={[styles.transparentCard, { marginBottom: insets.bottom + 12 }]}>
        <Status id="presented" value="transparent-modal" />
        <Status id="modal-under-presses" value={results.underPresses} />
        <Status id="modal-backdrop-presses" value={results.backdropPresses} />
        <LabButton id="close-transparent-modal" label="Close transparent-modal" onPress={close} />
      </View>
    </View>
  );
}

function CatalogScreen() {
  const navigation = useNavigation<Navigation>();
  const [results, setResults] = useContext(ResultsContext);
  const [query, setQuery] = useState("");
  const [descending, setDescending] = useState(false);

  useLayoutEffect(() => {
    const act = (headerAction: string) => setResults((now) => ({ ...now, headerAction }));
    const sort = () => setDescending((now) => !now);

    navigation.setOptions({
      headerLargeTitle: true,
      headerSearchBarOptions: {
        placeholder: "Search catalog",
        placement: "stacked",
        hideWhenScrolling: false,
        onChangeText: (event) => setQuery(event.nativeEvent.text),
      },
      headerRight: () => (
        <View style={lab.line}>
          <Pressable testID="header-sort" accessibilityRole="button" hitSlop={8} onPress={sort}>
            <Text style={styles.headerText}>Sort</Text>
          </Pressable>
          <Pressable
            testID="header-more"
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => act("more")}
          >
            <Text style={styles.headerText}>More</Text>
          </Pressable>
        </View>
      ),
      unstable_headerRightItems: () => [
        { type: "button", label: "Sort", onPress: sort },
        {
          type: "menu",
          label: "More",
          menu: {
            items: [
              { type: "action", label: "Mark all", onPress: () => act("mark-all") },
              { type: "action", label: "Clear marks", onPress: () => act("clear-marks") },
            ],
          },
        },
      ],
    });
  }, [navigation, setResults]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = CATALOG.filter((name) => name.toLowerCase().includes(needle));
    return descending ? matches.toReversed() : matches;
  }, [query, descending]);

  return (
    <FlatList
      testID="catalog-list"
      style={lab.screen}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      data={rows}
      keyExtractor={(name) => name}
      stickyHeaderIndices={[0]}
      ListHeaderComponent={
        <View style={styles.catalogStatus}>
          <Status id="matches" value={rows.length} />
          <Status id="order" value={descending ? "z-a" : "a-z"} />
          <Status id="catalog-row-pressed" value={results.rowPressed} />
          <Status id="catalog-header-action" value={results.headerAction} />
        </View>
      }
      renderItem={({ item }) => (
        <TouchableOpacity
          testID={`catalog-${item.toLowerCase().replace(" ", "-")}`}
          accessibilityRole="button"
          style={lab.row}
          onPress={() => setResults((now) => ({ ...now, rowPressed: item }))}
        >
          <Text style={lab.rowText}>{item}</Text>
        </TouchableOpacity>
      )}
    />
  );
}

function GuardScreen() {
  const navigation = useNavigation<Navigation>();
  const [results, setResults] = useContext(ResultsContext);
  const [note, setNote] = useState("");

  usePreventRemove(note !== "", ({ data }) => {
    setResults((now) => ({ ...now, guardPrompts: now.guardPrompts + 1 }));
    Alert.alert("Discard changes?", "The note has unsaved text.", [
      { text: "Keep", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          setResults((now) => ({ ...now, guardResult: "discarded" }));
          navigation.dispatch(data.action);
        },
      },
    ]);
  });

  return (
    <View style={[lab.screen, lab.content]}>
      <Status id="form-prompts" value={results.guardPrompts} />
      <Status id="note-length" value={note.length} />
      <TextInput
        testID="note-input"
        accessibilityLabel="Note"
        placeholder="Type to arm the guard"
        autoCapitalize="none"
        autoCorrect={false}
        style={lab.input}
        value={note}
        onChangeText={setNote}
      />
    </View>
  );
}

function DetailScreen() {
  const navigation = useNavigation<Navigation>();
  const [, setResults] = useContext(ResultsContext);
  const touchStart = useRef(Number.POSITIVE_INFINITY);
  const edgeSwipe = useRef(false);

  useEffect(
    () =>
      navigation.addListener("beforeRemove", (event) => {
        const swiped = edgeSwipe.current;
        const system = event.data.action.type === "GO_BACK";
        setResults((now) => ({
          ...now,
          leftBySwipe: now.leftBySwipe + (swiped ? 1 : 0),
          leftBySystem: now.leftBySystem + (!swiped && system ? 1 : 0),
          leftByHeader: now.leftByHeader + (!swiped && !system ? 1 : 0),
        }));
      }),
    [navigation, setResults],
  );

  useEffect(
    () =>
      navigation.addListener("gestureCancel", () => {
        edgeSwipe.current = false;
      }),
    [navigation],
  );

  return (
    <View
      style={[lab.screen, lab.content]}
      onTouchStart={(event) => {
        touchStart.current = event.nativeEvent.pageX;
        edgeSwipe.current = false;
      }}
      onTouchCancel={() => {
        edgeSwipe.current = Platform.OS === "ios" && touchStart.current < EDGE_WIDTH;
      }}
    >
      <Text testID="detail-shown" style={lab.status}>
        detail-shown: yes
      </Text>
      <Text style={lab.hint}>
        Leave by the header back button, the system back action, or a swipe from the left edge.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    flex: 1,
    padding: 16,
    paddingTop: 28,
    gap: 8,
    backgroundColor: "#fff",
  },
  sheetLow: {
    position: "absolute",
    left: 16,
    right: 16,
  },
  transparentRoot: {
    flex: 1,
    justifyContent: "flex-end",
  },
  transparentCard: {
    marginHorizontal: 12,
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 12,
    backgroundColor: "#fff",
  },
  headerText: {
    fontSize: 16,
    color: "#2563eb",
  },
  catalogStatus: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
});
