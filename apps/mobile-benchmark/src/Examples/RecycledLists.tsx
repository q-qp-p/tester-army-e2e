import { FlashList } from "@shopify/flash-list";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { lab } from "./labStyles";

const CASES = ["feed", "sections", "nested", "grid"] as const;
type Case = (typeof CASES)[number];

const FEED_KINDS = ["note", "photo", "promo"] as const;
type FeedKind = (typeof FEED_KINDS)[number];
type FeedRow = { id: number; kind: FeedKind };
const FEED: FeedRow[] = Array.from({ length: 2000 }, (_, index) => ({
  id: index + 1,
  kind: FEED_KINDS[index % FEED_KINDS.length] ?? "note",
}));
const FEED_HEIGHT: Record<FeedKind, number> = { note: 56, photo: 132, promo: 88 };

type SectionItem = { kind: "header"; letter: string } | { kind: "row"; letter: string; name: string };
const SECTION_ROWS = 8;
const SECTION_ITEMS: SectionItem[] = ["A", "B", "C", "D", "E", "F", "G", "H"].flatMap((letter) => [
  { kind: "header", letter } as const,
  ...Array.from({ length: SECTION_ROWS }, (_, index) => ({ kind: "row", letter, name: `${letter}${index + 1}` }) as const),
]);
const STICKY_INDICES = SECTION_ITEMS.flatMap((item, index) => (item.kind === "header" ? [index] : []));
const HEADER_HEIGHT = 40;

const SHELVES = Array.from({ length: 30 }, (_, index) => index + 1);
const CHIPS = Array.from({ length: 20 }, (_, index) => index + 1);
const SHELF_HEIGHT = 112;
const CHIP_WIDTH = 96;
const CHIP_HEIGHT = 64;

const CELLS = Array.from({ length: 120 }, (_, index) => index + 1);
const CELL_HEIGHT = 96;

export default function RecycledLists() {
  const [current, setCurrent] = useState<Case>("feed");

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
      {current === "feed" && <FeedCase />}
      {current === "sections" && <SectionsCase />}
      {current === "nested" && <NestedCase />}
      {current === "grid" && <GridCase />}
    </View>
  );
}

function FeedCase() {
  const [liked, setLiked] = useState<ReadonlySet<number>>(() => new Set());
  const [lastLiked, setLastLiked] = useState("none");

  const toggle = (id: number) => {
    if (!liked.has(id)) setLastLiked(`feed-row-${id}`);
    setLiked((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="liked-count" style={lab.status}>
          liked-count: {liked.size}
        </Text>
        <Text testID="last-liked" style={lab.status}>
          last-liked: {lastLiked}
        </Text>
      </View>
      <FlashList
        testID="feed-list"
        data={FEED}
        extraData={liked}
        keyExtractor={(row) => String(row.id)}
        getItemType={(row) => row.kind}
        renderItem={({ item: row }) => {
          const on = liked.has(row.id);
          return (
            <View testID={`feed-row-${row.id}`} style={[styles.feedRow, { height: FEED_HEIGHT[row.kind] }]}>
              <View style={styles.fill}>
                <Text style={lab.rowText}>Feed row {row.id}</Text>
                <Text style={lab.hint}>{row.kind}</Text>
              </View>
              <Pressable
                testID={`like-${row.id}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`Like row ${row.id}`}
                style={[styles.like, on && styles.likeOn]}
                onPress={() => toggle(row.id)}
              >
                <Text style={[styles.likeText, on && styles.likeTextOn]}>{on ? "Liked" : "Like"}</Text>
              </Pressable>
            </View>
          );
        }}
      />
    </View>
  );
}

function SectionsCase() {
  const [pressed, setPressed] = useState("none");
  const [headerPresses, setHeaderPresses] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="section-pressed" style={lab.status}>
          section-pressed: {pressed}
        </Text>
        <Text testID="section-header-presses" style={lab.status}>
          section-header-presses: {headerPresses}
        </Text>
      </View>
      <FlashList
        testID="sections-list"
        data={SECTION_ITEMS}
        stickyHeaderIndices={STICKY_INDICES}
        keyExtractor={(item) => (item.kind === "header" ? `header-${item.letter}` : item.name)}
        getItemType={(item) => item.kind}
        renderItem={({ item, target }) =>
          item.kind === "header" ? (
            <Pressable
              testID={target === "StickyHeader" ? "stuck-header" : `section-header-${item.letter}`}
              accessibilityRole="header"
              style={styles.sectionHeader}
              onPress={() => setHeaderPresses((count) => count + 1)}
            >
              <Text style={lab.heading}>Section {item.letter}</Text>
            </Pressable>
          ) : (
            <TouchableOpacity
              testID={`section-row-${item.name}`}
              accessibilityRole="button"
              style={lab.row}
              onPress={() => setPressed(`section-row-${item.name}`)}
            >
              <Text style={lab.rowText}>Row {item.name}</Text>
            </TouchableOpacity>
          )
        }
      />
    </View>
  );
}

function NestedCase() {
  const [chipPressed, setChipPressed] = useState("none");
  const [chipPresses, setChipPresses] = useState(0);
  const [verticalOffset, setVerticalOffset] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="chip-pressed" style={lab.status}>
          chip-pressed: {chipPressed}
        </Text>
        <Text testID="chip-presses" style={lab.status}>
          chip-presses: {chipPresses}
        </Text>
        <Text testID="vertical-offset" style={lab.status}>
          vertical-offset: {verticalOffset}
        </Text>
      </View>
      <FlashList
        testID="shelf-list"
        data={SHELVES}
        keyExtractor={(shelf) => String(shelf)}
        scrollEventThrottle={16}
        onScroll={(event) => setVerticalOffset(Math.round(event.nativeEvent.contentOffset.y / SHELF_HEIGHT))}
        renderItem={({ item: shelf }) => (
          <View style={styles.shelf}>
            <Text testID={`shelf-title-${shelf}`} style={lab.heading}>
              Shelf {shelf}
            </Text>
            <View style={styles.carousel}>
              <FlashList
                testID={`carousel-${shelf}`}
                horizontal
                showsHorizontalScrollIndicator={false}
                data={CHIPS}
                keyExtractor={(chip) => String(chip)}
                renderItem={({ item: chip }) => (
                  <TouchableOpacity
                    testID={`chip-${shelf}-${chip}`}
                    accessibilityRole="button"
                    style={styles.chip}
                    onPress={() => {
                      setChipPressed(`chip-${shelf}-${chip}`);
                      setChipPresses((count) => count + 1);
                    }}
                  >
                    <Text style={lab.buttonText}>
                      {shelf}.{chip}
                    </Text>
                  </TouchableOpacity>
                )}
              />
            </View>
          </View>
        )}
      />
    </View>
  );
}

function GridCase() {
  const [cellPressed, setCellPressed] = useState("none");
  const [cellPresses, setCellPresses] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="cell-pressed" style={lab.status}>
          cell-pressed: {cellPressed}
        </Text>
        <Text testID="cell-presses" style={lab.status}>
          cell-presses: {cellPresses}
        </Text>
      </View>
      <FlashList
        testID="grid-list"
        numColumns={3}
        data={CELLS}
        keyExtractor={(cell) => String(cell)}
        renderItem={({ item: cell }) => (
          <TouchableOpacity
            testID={`grid-cell-${cell}`}
            accessibilityRole="button"
            style={styles.cell}
            onPress={() => {
              setCellPressed(`grid-cell-${cell}`);
              setCellPresses((count) => count + 1);
            }}
          >
            <Text style={lab.rowText}>Cell {cell}</Text>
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
  feedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
  like: {
    minWidth: 72,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 18,
  },
  likeOn: { borderColor: "#dc2626", backgroundColor: "#dc2626" },
  likeText: { fontSize: 14, fontWeight: "600", color: "#1f2937" },
  likeTextOn: { color: "#fff" },
  sectionHeader: {
    height: HEADER_HEIGHT,
    paddingHorizontal: 16,
    justifyContent: "center",
    backgroundColor: "#e5e7eb",
  },
  shelf: {
    height: SHELF_HEIGHT,
    paddingTop: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  carousel: { height: CHIP_HEIGHT },
  chip: {
    width: CHIP_WIDTH - 8,
    height: CHIP_HEIGHT,
    marginRight: 8,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  cell: {
    height: CELL_HEIGHT - 8,
    margin: 4,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
});
