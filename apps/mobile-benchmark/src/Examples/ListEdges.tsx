import { useState } from "react";
import { Pressable, ScrollView, SectionList, StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { lab, ROW_HEIGHT } from "./labStyles";

const CASES = ["sections", "sliver", "bar", "peek", "one-page"] as const;
type Case = (typeof CASES)[number];

const SECTION_ROWS = 8;
const SECTIONS = ["A", "B", "C", "D", "E", "F"].map((title) => ({
  title,
  data: Array.from({ length: SECTION_ROWS }, (_, index) => `${title}${index + 1}`),
}));
const SECTION_CELLS = SECTIONS.length * (SECTION_ROWS + 1);

const SLIVER_ROWS = Array.from({ length: 12 }, (_, index) => index + 1);
const SLIVER_HEIGHT = ROW_HEIGHT * 5 + 8;

const COVERED_ROWS = Array.from({ length: 30 }, (_, index) => index + 1);
const BAR_HEIGHT = 180;

const PEEK = 12;
const PEEK_ITEMS = Array.from({ length: 8 }, (_, index) => index + 1);
const PEEK_CARD_WIDTH = 120;

const ONE_PAGE_ROWS = Array.from({ length: 5 }, (_, index) => index + 1);
const ONE_PAGE_OVERFLOW = 20;

export default function ListEdges() {
  const [current, setCurrent] = useState<Case>("sections");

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
      {current === "sections" && <SectionsCase />}
      {current === "sliver" && <SliverCase />}
      {current === "bar" && <BarCase />}
      {current === "peek" && <PeekCase />}
      {current === "one-page" && <OnePageCase />}
    </View>
  );
}

function SectionsCase() {
  const [item, setItem] = useState("none");
  const [headerPresses, setHeaderPresses] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="item-pressed" style={lab.status}>
          item-pressed: {item}
        </Text>
        <Text testID="header-presses" style={lab.status}>
          header-presses: {headerPresses}
        </Text>
      </View>
      <SectionList
        testID="section-list"
        sections={SECTIONS}
        stickySectionHeadersEnabled
        initialNumToRender={SECTION_CELLS}
        keyExtractor={(name) => name}
        renderSectionHeader={({ section }) => (
          <Pressable
            testID={`section-header-${section.title}`}
            accessibilityRole="header"
            style={styles.sectionHeader}
            onPress={() => setHeaderPresses((count) => count + 1)}
          >
            <Text style={lab.heading}>Section {section.title}</Text>
          </Pressable>
        )}
        renderItem={({ item: name }) => (
          <TouchableOpacity
            testID={`item-${name}`}
            accessibilityRole="button"
            style={lab.row}
            onPress={() => setItem(`item-${name}`)}
          >
            <Text style={lab.rowText}>Item {name}</Text>
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

function SliverCase() {
  const [action, setAction] = useState("none");
  const [footerPresses, setFooterPresses] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="action-pressed" style={lab.status}>
          action-pressed: {action}
        </Text>
        <Text testID="footer-presses" style={lab.status}>
          footer-presses: {footerPresses}
        </Text>
      </View>
      <ScrollView testID="sliver-list" style={styles.sliverList}>
        {SLIVER_ROWS.map((row) => (
          <View key={row} testID={`sliver-row-${row}`} style={[lab.row, styles.sliverRow]}>
            <Text style={lab.rowText}>Sliver row {row}</Text>
            <Pressable
              testID={`sliver-action-${row}`}
              accessibilityRole="button"
              style={styles.sliverAction}
              onPress={() => setAction(`sliver-action-${row}`)}
            >
              <Text style={styles.sliverActionText}>Act {row}</Text>
            </Pressable>
          </View>
        ))}
      </ScrollView>
      <TouchableOpacity
        testID="footer-button"
        accessibilityRole="button"
        style={[lab.button, styles.footerButton]}
        onPress={() => setFooterPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Footer</Text>
      </TouchableOpacity>
    </View>
  );
}

function BarCase() {
  const [row, setRow] = useState("none");
  const [barPresses, setBarPresses] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="row-pressed" style={lab.status}>
          row-pressed: {row}
        </Text>
        <Text testID="bar-presses" style={lab.status}>
          bar-presses: {barPresses}
        </Text>
      </View>
      <View style={styles.fill}>
        <ScrollView testID="covered-list" style={styles.fill} contentContainerStyle={styles.coveredContent}>
          {COVERED_ROWS.map((item) => (
            <TouchableOpacity
              key={item}
              testID={`covered-row-${item}`}
              accessibilityRole="button"
              style={lab.row}
              onPress={() => setRow(`covered-row-${item}`)}
            >
              <Text style={lab.rowText}>Covered row {item}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
        <View testID="bottom-bar" style={styles.bottomBar}>
          <Pressable
            testID="bar-button"
            accessibilityRole="button"
            style={styles.barButton}
            onPress={() => setBarPresses((count) => count + 1)}
          >
            <Text style={lab.buttonText}>Bar button</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function PeekCase() {
  const [row, setRow] = useState("none");
  const [card, setCard] = useState("none");
  const [missed, setMissed] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="peek-row-pressed" style={lab.status}>
          peek-row-pressed: {row}
        </Text>
        <Text testID="peek-card-pressed" style={lab.status}>
          peek-card-pressed: {card}
        </Text>
        <Text testID="missed-taps" style={lab.status}>
          missed-taps: {missed}
        </Text>
      </View>
      <View style={styles.fill}>
        <Pressable
          testID="peek-miss"
          accessibilityLabel="Miss pad"
          style={StyleSheet.absoluteFill}
          onPress={() => setMissed((count) => count + 1)}
        />
        <ScrollView testID="peek-list" style={styles.peekList}>
          {PEEK_ITEMS.map((item) => (
            <TouchableOpacity
              key={item}
              testID={`peek-row-${item}`}
              accessibilityRole="button"
              style={lab.row}
              onPress={() => setRow(`peek-row-${item}`)}
            >
              <Text style={lab.rowText}>Peek row {item}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
        <ScrollView testID="peek-cards" horizontal showsHorizontalScrollIndicator={false} style={styles.peekCards}>
          {PEEK_ITEMS.map((item) => (
            <Pressable
              key={item}
              testID={`peek-card-${item}`}
              accessibilityRole="button"
              style={styles.peekCard}
              onPress={() => setCard(`peek-card-${item}`)}
            >
              <Text style={lab.rowText}>Card {item}</Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>
    </View>
  );
}

function OnePageCase() {
  const [pressed, setPressed] = useState("no");
  const [viewport, setViewport] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="one-page-pressed" style={lab.status}>
          one-page-pressed: {pressed}
        </Text>
      </View>
      <ScrollView
        testID="one-page-scroll"
        style={styles.fill}
        contentContainerStyle={[styles.onePageContent, viewport > 0 && { minHeight: viewport + ONE_PAGE_OVERFLOW }]}
        onLayout={(event) => setViewport(event.nativeEvent.layout.height)}
      >
        <View>
          {ONE_PAGE_ROWS.map((item) => (
            <View key={item} testID={`one-page-row-${item}`} style={lab.row}>
              <Text style={lab.rowText}>One page row {item}</Text>
            </View>
          ))}
        </View>
        <TouchableOpacity
          testID="one-page-bottom"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => setPressed("yes")}
        >
          <Text style={lab.buttonText}>Bottom button</Text>
        </TouchableOpacity>
      </ScrollView>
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
  sectionHeader: {
    height: 44,
    paddingHorizontal: 16,
    justifyContent: "center",
    backgroundColor: "#eef0f3",
  },
  sliverList: { height: SLIVER_HEIGHT, flexGrow: 0, flexShrink: 0 },
  sliverRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  sliverAction: {
    alignSelf: "flex-end",
    width: 64,
    height: 24,
    marginBottom: 4,
    borderRadius: 6,
    backgroundColor: "#2563eb",
    alignItems: "center",
    justifyContent: "center",
  },
  sliverActionText: { fontSize: 12, fontWeight: "600", color: "#fff" },
  footerButton: { borderRadius: 0 },
  coveredContent: { paddingBottom: BAR_HEIGHT },
  bottomBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: BAR_HEIGHT,
    backgroundColor: "#1f2937",
  },
  barButton: { flex: 1, alignItems: "center", justifyContent: "center" },
  peekList: { height: ROW_HEIGHT * 3 + PEEK, flexGrow: 0, flexShrink: 0 },
  peekCards: {
    alignSelf: "flex-start",
    width: PEEK_CARD_WIDTH * 2 + PEEK,
    height: 80,
    flexGrow: 0,
    flexShrink: 0,
    marginTop: 32,
    marginLeft: 12,
  },
  peekCard: {
    width: PEEK_CARD_WIDTH,
    height: 80,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#9ca3af",
    backgroundColor: "#dfe8f6",
    alignItems: "center",
    justifyContent: "center",
  },
  onePageContent: { justifyContent: "space-between" },
});
