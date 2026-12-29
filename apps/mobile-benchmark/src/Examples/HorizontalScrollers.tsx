import { useRef, useState } from "react";
import {
  FlatList,
  LogBox,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["carousel", "nested", "tabs", "inverted"] as const;
type Case = (typeof CASES)[number];

const CARDS = Array.from({ length: 20 }, (_, index) => index + 1);
const PAGE_ROWS = Array.from({ length: 12 }, (_, index) => index + 1);
const INNER_ITEMS = Array.from({ length: 12 }, (_, index) => index + 1);
const PANES = ["one", "two", "three"] as const;
type Pane = (typeof PANES)[number];
const MESSAGE_COUNT = 60;
const MESSAGES = Array.from({ length: MESSAGE_COUNT }, (_, index) => MESSAGE_COUNT - index);
const MAP_DRAG_SLOP = 4;

type ScrollEnd = NativeSyntheticEvent<NativeScrollEvent>;

const NESTED_CASE_SAME_AXIS_WARNING = "VirtualizedLists should never be nested";
LogBox.ignoreLogs([NESTED_CASE_SAME_AXIS_WARNING]);

const pageIndex = (event: ScrollEnd) =>
  Math.round(event.nativeEvent.contentOffset.x / event.nativeEvent.layoutMeasurement.width);

export default function HorizontalScrollers() {
  const [current, setCurrent] = useState<Case>("carousel");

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
      {current === "carousel" && <CarouselCase />}
      {current === "nested" && <NestedCase />}
      {current === "tabs" && <TabsCase />}
      {current === "inverted" && <InvertedCase />}
    </View>
  );
}

function CarouselCase() {
  const [card, setCard] = useState("none");
  const [row, setRow] = useState("none");
  const [mapDrags, setMapDrags] = useState(0);
  const [mapHeld, setMapHeld] = useState(false);
  const counted = useRef(false);

  const mapResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: () => {
        counted.current = false;
        setMapHeld(true);
      },
      onPanResponderMove: (_event, gesture) => {
        if (counted.current || Math.hypot(gesture.dx, gesture.dy) < MAP_DRAG_SLOP) return;
        counted.current = true;
        setMapDrags((count) => count + 1);
      },
      onPanResponderRelease: () => setMapHeld(false),
      onPanResponderTerminate: () => {
        const touchTakenByMovingScroller = !counted.current;
        if (touchTakenByMovingScroller) setMapDrags((count) => count + 1);
        setMapHeld(false);
      },
    }),
  ).current;

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="card-pressed" style={lab.status}>
          card-pressed: {card}
        </Text>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {row}
        </Text>
        <Text testID="map-drags" style={lab.status}>
          map-drags: {mapDrags}
        </Text>
      </View>
      <ScrollView testID="page-scroll" style={styles.fill} scrollEnabled={!mapHeld}>
        <FlatList
          testID="chip-carousel"
          horizontal
          data={CARDS}
          keyExtractor={(item) => String(item)}
          showsHorizontalScrollIndicator={false}
          style={styles.carousel}
          contentContainerStyle={styles.carouselContent}
          renderItem={({ item }) => (
            <Pressable
              testID={`card-${item}`}
              accessibilityRole="button"
              style={styles.card}
              onPress={() => setCard(`card-${item}`)}
            >
              <Text style={lab.rowText}>Card {item}</Text>
            </Pressable>
          )}
        />
        <View testID="map-block" style={styles.mapBlock} {...mapResponder.panHandlers}>
          <Text style={lab.hint}>This block takes every drag and never scrolls the page.</Text>
        </View>
        {PAGE_ROWS.map((item) => (
          <TouchableOpacity
            key={item}
            testID={`page-row-${item}`}
            accessibilityRole="button"
            style={lab.row}
            onPress={() => setRow(`page-row-${item}`)}
          >
            <Text style={lab.rowText}>Page row {item}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>
    </View>
  );
}

function NestedCase() {
  const { width } = useWindowDimensions();
  const [page, setPage] = useState(1);
  const [inner, setInner] = useState("none");
  const [pagerDrags, setPagerDrags] = useState(0);
  const [innerDrags, setInnerDrags] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="page" style={lab.status}>
          page: {page}
        </Text>
        <Text testID="inner-pressed" style={lab.status}>
          inner-pressed: {inner}
        </Text>
        <Text testID="pager-drags" style={lab.status}>
          pager-drags: {pagerDrags}
        </Text>
        <Text testID="inner-drags" style={lab.status}>
          inner-drags: {innerDrags}
        </Text>
      </View>
      <ScrollView
        testID="outer-pager"
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        style={styles.fill}
        onScrollBeginDrag={() => setPagerDrags((count) => count + 1)}
        onMomentumScrollEnd={(event) => setPage(pageIndex(event) + 1)}
      >
        <View testID="page-1" style={{ width }}>
          <View style={styles.pageUpper}>
            <FlatList
              testID="inner-carousel"
              horizontal
              nestedScrollEnabled
              data={INNER_ITEMS}
              keyExtractor={(item) => String(item)}
              showsHorizontalScrollIndicator={false}
              style={styles.fill}
              contentContainerStyle={styles.carouselContent}
              onScrollBeginDrag={() => setInnerDrags((count) => count + 1)}
              renderItem={({ item }) => (
                <Pressable
                  testID={`inner-${item}`}
                  accessibilityRole="button"
                  style={styles.innerItem}
                  onPress={() => setInner(`inner-${item}`)}
                >
                  <Text style={lab.rowText}>Inner {item}</Text>
                </Pressable>
              )}
            />
          </View>
          <View style={styles.pageLower}>
            <Text style={lab.heading}>Page 1</Text>
            <Text style={lab.hint}>Plain content. A swipe here turns the page.</Text>
          </View>
        </View>
        <View testID="page-2" style={[styles.pagePlain, { width }]}>
          <Text style={lab.heading}>Page 2</Text>
        </View>
        <View testID="page-3" style={[styles.pagePlain, { width }]}>
          <Text style={lab.heading}>Page 3</Text>
        </View>
      </ScrollView>
    </View>
  );
}

function TabsCase() {
  const { width } = useWindowDimensions();
  const pager = useRef<ScrollView>(null);
  const [selected, setSelected] = useState<Pane>("one");
  const [action, setAction] = useState("none");

  const select = (pane: Pane) => {
    setSelected(pane);
    pager.current?.scrollTo({ x: PANES.indexOf(pane) * width, animated: true });
  };

  const settled = (event: ScrollEnd) => {
    const pane = PANES[pageIndex(event)];
    if (pane !== undefined) setSelected(pane);
  };

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="pane-action" style={lab.status}>
          pane-action: {action}
        </Text>
      </View>
      <View testID="pager-tabs" accessibilityRole="tablist" style={styles.pagerTabs}>
        {PANES.map((pane) => {
          const active = selected === pane;
          return (
            <Pressable
              key={pane}
              testID={`pager-tab-${pane}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              style={[styles.pagerTab, active && styles.pagerTabSelected]}
              onPress={() => select(pane)}
            >
              <Text style={lab.tabText}>{pane}</Text>
            </Pressable>
          );
        })}
      </View>
      <ScrollView
        ref={pager}
        testID="tab-pager"
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        style={styles.fill}
        onMomentumScrollEnd={settled}
      >
        {PANES.map((pane) => (
          <View key={pane} style={[styles.pane, { width }]}>
            <Text testID={`pane-${pane}`} style={lab.heading}>
              Pane {pane}
            </Text>
            <TouchableOpacity
              testID={`pane-action-${pane}`}
              accessibilityRole="button"
              style={lab.button}
              onPress={() => setAction(pane)}
            >
              <Text style={lab.buttonText}>Action {pane}</Text>
            </TouchableOpacity>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function InvertedCase() {
  const [message, setMessage] = useState("none");

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="message-pressed" style={lab.status}>
          message-pressed: {message}
        </Text>
      </View>
      <FlatList
        testID="chat-list"
        inverted
        data={MESSAGES}
        keyExtractor={(item) => String(item)}
        getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: ROW_HEIGHT * index, index })}
        renderItem={({ item }) => (
          <TouchableOpacity
            testID={`message-${item}`}
            accessibilityRole="button"
            style={lab.row}
            onPress={() => setMessage(`message-${item}`)}
          >
            <Text style={lab.rowText}>Message {item}</Text>
          </TouchableOpacity>
        )}
      />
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
  carousel: { flexGrow: 0 },
  carouselContent: { padding: 8, gap: 8 },
  card: {
    width: 140,
    height: 96,
    borderRadius: 8,
    backgroundColor: "#dfe8f6",
    alignItems: "center",
    justifyContent: "center",
  },
  mapBlock: {
    height: 260,
    padding: 16,
    backgroundColor: "#e8f6df",
    alignItems: "center",
    justifyContent: "center",
  },
  pageUpper: { flex: 11, backgroundColor: "#f3f4f6" },
  pageLower: { flex: 9, padding: 16, gap: 8 },
  pagePlain: { padding: 16, gap: 8 },
  innerItem: {
    width: 140,
    borderRadius: 8,
    backgroundColor: "#dfe8f6",
    alignItems: "center",
    justifyContent: "center",
  },
  pagerTabs: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  pagerTab: {
    flex: 1,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  pagerTabSelected: { borderBottomColor: "#1f2937" },
  pane: { padding: 16, gap: 12 },
});
