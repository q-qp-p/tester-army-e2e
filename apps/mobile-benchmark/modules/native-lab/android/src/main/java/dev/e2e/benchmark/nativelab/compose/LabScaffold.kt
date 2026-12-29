@file:OptIn(ExperimentalMaterial3Api::class)

package dev.e2e.benchmark.nativelab.compose

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R

@OptIn(ExperimentalComposeUiApi::class)
@Composable
internal fun LabScaffold(
  title: String,
  onDone: () -> Unit,
  navigationIcon: @Composable () -> Unit,
  modifier: Modifier = Modifier,
  actions: @Composable RowScope.() -> Unit = {},
  bottomBar: @Composable () -> Unit = {},
  snackbarHost: @Composable () -> Unit = {},
  content: @Composable ColumnScope.() -> Unit,
) {
  Scaffold(
    modifier = modifier.semantics { testTagsAsResourceId = true },
    topBar = {
      TopAppBar(
        title = { Text(title) },
        navigationIcon = navigationIcon,
        actions = {
          actions()
          TextButton(onClick = onDone, modifier = Modifier.testTag("native-done")) { Text("Done") }
        },
      )
    },
    bottomBar = bottomBar,
    snackbarHost = snackbarHost,
  ) { padding ->
    Column(
      modifier = Modifier
        .padding(padding)
        .fillMaxSize(),
      content = content,
    )
  }
}

@Composable
internal fun UpButton(onClick: () -> Unit) {
  IconButton(onClick = onClick, modifier = Modifier.testTag("native-up")) {
    Icon(painterResource(R.drawable.native_lab_ic_arrow_back), contentDescription = "Back")
  }
}

@Composable
internal fun StatusBlock(content: @Composable ColumnScope.() -> Unit) {
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .background(MaterialTheme.colorScheme.surfaceVariant)
      .padding(horizontal = 16.dp, vertical = 8.dp),
    content = content,
  )
}

@Composable
internal fun StatusLine(label: String, value: String) {
  Text(
    text = "$label: $value",
    modifier = Modifier.testTag(label),
    style = MaterialTheme.typography.bodySmall,
  )
}
