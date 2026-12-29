package dev.e2e.benchmark.nativelab.compose

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.PrimaryScrollableTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R
import kotlinx.coroutines.launch

private val Pages = listOf("Overview", "Activity", "Members", "Billing", "Security", "Integrations", "Notifications", "Advanced")

private enum class Destination(val label: String, @DrawableRes val icon: Int) {
  Home("Home", R.drawable.native_lab_ic_home),
  Search("Search", R.drawable.native_lab_ic_search),
  Profile("Profile", R.drawable.native_lab_ic_person),
}

@Composable
internal fun PagerCase(onDone: () -> Unit, onBack: () -> Unit) {
  val pagerState = rememberPagerState { Pages.size }
  var destination by rememberSaveable { mutableStateOf(Destination.Home) }
  var opened by rememberSaveable { mutableStateOf("none") }
  val scope = rememberCoroutineScope()

  LabScaffold(
    title = "Pager",
    onDone = onDone,
    navigationIcon = { UpButton(onBack) },
    bottomBar = {
      NavigationBar {
        Destination.entries.forEach { item ->
          NavigationBarItem(
            selected = destination == item,
            onClick = { destination = item },
            icon = { Icon(painterResource(item.icon), contentDescription = null) },
            label = { Text(item.label) },
            modifier = Modifier.testTag("nav-${item.label.lowercase()}"),
          )
        }
      }
    },
  ) {
    StatusBlock {
      StatusLine("page", Pages[pagerState.settledPage])
      StatusLine("destination", destination.label)
      StatusLine("opened", opened)
    }
    PrimaryScrollableTabRow(selectedTabIndex = pagerState.currentPage, modifier = Modifier.testTag("tabs")) {
      Pages.forEachIndexed { index, title ->
        Tab(
          selected = pagerState.currentPage == index,
          onClick = { scope.launch { pagerState.animateScrollToPage(index) } },
          text = { Text(title) },
          modifier = Modifier.testTag("tab-${title.lowercase()}"),
        )
      }
    }
    HorizontalPager(
      state = pagerState,
      modifier = Modifier
        .weight(1f)
        .testTag("pager"),
    ) { page ->
      Column(
        verticalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
          .fillMaxSize()
          .padding(16.dp),
      ) {
        Text("${Pages[page]} settings", style = MaterialTheme.typography.headlineSmall)
        Button(onClick = { opened = Pages[page] }, modifier = Modifier.testTag("open-page")) {
          Text("Open ${Pages[page].lowercase()}")
        }
      }
    }
  }
}
