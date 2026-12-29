package dev.e2e.benchmark.nativelab.views

import android.os.Bundle
import android.view.LayoutInflater
import android.view.Menu
import android.view.MenuInflater
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import androidx.activity.OnBackPressedCallback
import androidx.core.view.GravityCompat
import androidx.core.view.MenuProvider
import androidx.drawerlayout.widget.DrawerLayout
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import com.google.android.material.tabs.TabLayoutMediator
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentPagerBinding
import dev.e2e.benchmark.nativelab.databinding.NativeLabItemPageBinding

private val Pages = listOf("Overview", "Activity", "Members", "Billing", "Security", "Integrations", "Notifications", "Advanced")

internal class PagerFragment : Fragment(R.layout.native_lab_fragment_pager) {
  private var opened = "none"
  private var drawerSelection = "none"

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentPagerBinding.bind(view)

    fun render() {
      binding.page.text = "page: ${Pages[binding.pager.currentItem]}"
      binding.opened.text = "opened: $opened"
      binding.drawerState.text = "drawer: ${if (binding.drawer.isDrawerOpen(GravityCompat.START)) "open" else "closed"}"
      binding.drawerSelection.text = "drawer-selection: $drawerSelection"
    }

    binding.pager.adapter = PagesAdapter {
      opened = it
      render()
    }
    TabLayoutMediator(binding.tabs, binding.pager) { tab, position -> tab.text = Pages[position] }.attach()
    binding.pager.registerOnPageChangeCallback(
      object : ViewPager2.OnPageChangeCallback() {
        override fun onPageSelected(position: Int) = render()
      },
    )

    val closeDrawerOnBack = object : OnBackPressedCallback(false) {
      override fun handleOnBackPressed() = binding.drawer.closeDrawer(GravityCompat.START)
    }
    requireActivity().onBackPressedDispatcher.addCallback(viewLifecycleOwner, closeDrawerOnBack)
    binding.drawer.addDrawerListener(
      object : DrawerLayout.SimpleDrawerListener() {
        override fun onDrawerOpened(drawerView: View) {
          closeDrawerOnBack.isEnabled = true
          render()
        }

        override fun onDrawerClosed(drawerView: View) {
          closeDrawerOnBack.isEnabled = false
          render()
        }
      },
    )
    binding.drawerMenu.setNavigationItemSelectedListener { item ->
      drawerSelection = item.title.toString().lowercase()
      binding.drawer.closeDrawer(GravityCompat.START)
      render()
      true
    }

    requireActivity().addMenuProvider(
      object : MenuProvider {
        override fun onCreateMenu(menu: Menu, menuInflater: MenuInflater) {
          menuInflater.inflate(R.menu.native_lab_menu_pager, menu)
        }

        override fun onMenuItemSelected(menuItem: MenuItem): Boolean {
          if (menuItem.itemId != R.id.open_drawer) return false
          binding.drawer.openDrawer(GravityCompat.START)
          return true
        }
      },
      viewLifecycleOwner,
      Lifecycle.State.RESUMED,
    )
    render()
  }
}

private class PageHolder(val binding: NativeLabItemPageBinding) : RecyclerView.ViewHolder(binding.root)

private class PagesAdapter(private val onOpen: (String) -> Unit) : RecyclerView.Adapter<PageHolder>() {
  override fun getItemCount(): Int = Pages.size

  override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): PageHolder =
    PageHolder(NativeLabItemPageBinding.inflate(LayoutInflater.from(parent.context), parent, false))

  override fun onBindViewHolder(holder: PageHolder, position: Int) {
    val page = Pages[position]
    holder.binding.pageTitle.text = "$page settings"
    holder.binding.openPage.text = "Open ${page.lowercase()}"
    holder.binding.openPage.setOnClickListener { onOpen(page) }
  }
}
