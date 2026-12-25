local M = {}

local function escape(text)
  return (text:gsub("%%", "%%%%"))
end

local function base_name(name)
  local normalized = name:gsub("/+$", "")
  if normalized == "" then
    return name
  end
  local tail = vim.fn.fnamemodify(normalized, ":t")
  return tail ~= "" and tail or normalized
end

local function buffer_label(name, duplicate_tails)
  if name == "" then
    return "[No Name]"
  end
  local normalized = name:gsub("/+$", "")
  if normalized == "" then
    return name
  end
  local tail = base_name(normalized)
  if duplicate_tails[tail] then
    local parent = vim.fn.fnamemodify(normalized, ":h:t")
    if parent ~= "" and parent ~= "." then
      return parent .. "/" .. tail
    end
  end
  return tail
end

local function is_editable_window(win)
  if not vim.api.nvim_win_is_valid(win) then
    return false
  end
  if vim.api.nvim_win_get_config(win).relative ~= "" then
    return false
  end
  return not vim.wo[win].winfixbuf
end

local function resolve_target_win()
  local current = vim.api.nvim_get_current_win()
  if is_editable_window(current) then
    return current
  end
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    if is_editable_window(win) then
      return win
    end
  end
  return nil
end

function M.click(bufnr, _, button)
  if button and button ~= "l" then
    return
  end
  if not bufnr or not vim.api.nvim_buf_is_valid(bufnr) then
    return
  end
  local target = resolve_target_win()
  if not target then
    return
  end
  vim.api.nvim_set_current_win(target)
  pcall(vim.api.nvim_set_current_buf, bufnr)
end

local function select_visible_range(tabs, active_idx, budget)
  local total = 0
  for _, tab in ipairs(tabs) do
    total = total + tab.width
  end
  if total <= budget or #tabs == 0 then
    return 1, #tabs
  end

  local anchor = active_idx or 1
  local left = anchor
  local right = anchor
  local used = tabs[anchor].width

  while true do
    local grew = false
    if right < #tabs then
      local reserve = (left > 1 and 2 or 0) + (right + 1 < #tabs and 2 or 0)
      if used + tabs[right + 1].width + reserve <= budget then
        right = right + 1
        used = used + tabs[right].width
        grew = true
      end
    end
    if left > 1 then
      local reserve = (left - 1 > 1 and 2 or 0) + (right < #tabs and 2 or 0)
      if used + tabs[left - 1].width + reserve <= budget then
        left = left - 1
        used = used + tabs[left].width
        grew = true
      end
    end
    if not grew then
      break
    end
  end

  return left, right
end

function M.render(max_width)
  local current = vim.api.nvim_get_current_buf()
  local buffers = vim.fn.getbufinfo({ buflisted = 1 })
  table.sort(buffers, function(a, b)
    return a.bufnr < b.bufnr
  end)

  local tail_counts = {}
  local duplicate_tails = {}
  for _, buf in ipairs(buffers) do
    if buf.name ~= "" then
      local tail = base_name(buf.name)
      tail_counts[tail] = (tail_counts[tail] or 0) + 1
      if tail_counts[tail] > 1 then
        duplicate_tails[tail] = true
      end
    end
  end

  local tabs = {}
  local active_idx = nil
  for i, buf in ipairs(buffers) do
    if buf.bufnr == current then
      active_idx = i
    end
    local hl = buf.bufnr == current and "%#TabLineSel#" or "%#TabLine#"
    local raw_label = buffer_label(buf.name, duplicate_tails)
    local modified = buf.changed == 1 and " ●" or ""
    local text = " " .. raw_label .. modified .. " "
    tabs[i] = {
      rendered = string.format("%s%%%d@v:lua.ConfigTablineClick@%s%%X", hl, buf.bufnr, escape(text)),
      width = vim.fn.strdisplaywidth(text),
    }
  end

  local count = #buffers
  local summary = string.format(" %d %s ", count, count == 1 and "buf" or "bufs")
  local tab_count = #vim.api.nvim_list_tabpages()
  if tab_count > 1 then
    local current_tab = vim.fn.tabpagenr()
    summary = string.format(" Tab %d/%d ·%s", current_tab, tab_count, summary)
  end

  local columns = max_width or vim.o.columns
  local budget = math.max(0, columns - vim.fn.strdisplaywidth(summary))
  local left, right = select_visible_range(tabs, active_idx, budget)

  local parts = {}
  if left > 1 then
    parts[#parts + 1] = "%#TabLine#‹ "
  end
  for i = left, right do
    parts[#parts + 1] = tabs[i].rendered
  end
  if right < #tabs then
    parts[#parts + 1] = "%#TabLine# ›"
  end

  parts[#parts + 1] = "%#TabLineFill#%="
  parts[#parts + 1] = "%#StatusLine#" .. summary

  return table.concat(parts)
end

function M.setup()
  _G.ConfigTabline = M.render
  _G.ConfigTablineClick = M.click
  vim.o.showtabline = 2
  vim.o.tabline = "%!v:lua.ConfigTabline()"
end

return M
