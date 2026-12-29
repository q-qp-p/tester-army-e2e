@file:OptIn(ExperimentalMaterial3Api::class)

package dev.e2e.benchmark.nativelab.compose

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AssistChip
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val RowCount = 500
private const val SectionSize = 50
private const val ChipCount = 20
private const val RefreshMillis = 500L

@Composable
internal fun ListCase(onDone: () -> Unit, onBack: () -> Unit) {
  val rows = remember { mutableStateListOf<Int>().apply { addAll(1..RowCount) } }
  val favorites = remember { mutableStateMapOf<Int, Int>() }
  var refreshing by remember { mutableStateOf(false) }
  var refreshes by rememberSaveable { mutableIntStateOf(0) }
  var dismissed by rememberSaveable { mutableStateOf("none") }
  var lastFavorite by rememberSaveable { mutableStateOf("none") }
  var rowPresses by rememberSaveable { mutableIntStateOf(0) }
  var chip by rememberSaveable { mutableStateOf("none") }
  val scope = rememberCoroutineScope()

  LabScaffold(title = "List", onDone = onDone, navigationIcon = { UpButton(onBack) }) {
    StatusBlock {
      StatusLine("refreshes", refreshes.toString())
      StatusLine("row-count", rows.size.toString())
      StatusLine("dismissed", dismissed)
      StatusLine("last-favorite", lastFavorite)
      StatusLine("favorite-presses", favorites.values.sum().toString())
      StatusLine("row-presses", rowPresses.toString())
      StatusLine("chip", chip)
    }
    PullToRefreshBox(
      isRefreshing = refreshing,
      onRefresh = {
        refreshing = true
        scope.launch {
          delay(RefreshMillis)
          refreshes += 1
          refreshing = false
        }
      },
      modifier = Modifier.weight(1f),
    ) {
      LazyColumn(
        modifier = Modifier
          .fillMaxSize()
          .testTag("rows"),
      ) {
        item(key = "chips") {
          LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.testTag("chips"),
          ) {
            items(ChipCount) { index ->
              val label = "Chip ${index + 1}"
              AssistChip(
                onClick = { chip = label },
                label = { Text(label) },
                modifier = Modifier.testTag("chip-${index + 1}"),
              )
            }
          }
        }
        rows.groupBy { (it - 1) / SectionSize }.forEach { (section, sectionRows) ->
          stickyHeader(key = "section-$section") {
            Text(
              text = "Section ${section + 1}",
              style = MaterialTheme.typography.titleSmall,
              modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surfaceContainerHigh)
                .padding(horizontal = 16.dp, vertical = 8.dp)
                .semantics { heading() },
            )
          }
          items(sectionRows, key = { it }) { row ->
            DismissibleRow(
              row = row,
              onDismiss = {
                rows.remove(row)
                dismissed = "Row $row"
              },
              onFavorite = {
                val presses = (favorites[row] ?: 0) + 1
                favorites[row] = presses
                lastFavorite = "Row $row x$presses"
              },
              onPress = { rowPresses += 1 },
            )
          }
        }
      }
    }
  }
}

@Composable
private fun LazyItemScope.DismissibleRow(row: Int, onDismiss: () -> Unit, onFavorite: () -> Unit, onPress: () -> Unit) {
  val state = rememberSwipeToDismissBoxState()

  SwipeToDismissBox(
    state = state,
    enableDismissFromStartToEnd = false,
    onDismiss = { onDismiss() },
    backgroundContent = {
      Box(
        contentAlignment = Alignment.CenterEnd,
        modifier = Modifier
          .fillMaxSize()
          .background(MaterialTheme.colorScheme.errorContainer)
          .padding(horizontal = 24.dp),
      ) {
        Icon(painterResource(R.drawable.native_lab_ic_delete), contentDescription = null)
      }
    },
    modifier = Modifier.animateItem(),
  ) {
    ListItem(
      headlineContent = { Text("Row $row") },
      trailingContent = {
        IconButton(onClick = onFavorite) {
          Icon(painterResource(R.drawable.native_lab_ic_star), contentDescription = "Favorite row $row")
        }
      },
      modifier = Modifier
        .clickable(onClick = onPress)
        .testTag("row-$row"),
    )
  }
}
