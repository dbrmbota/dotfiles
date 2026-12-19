-- Migrated from herdr-app (/Users/dbrmbota/.config/herdr-app/keys.json)
-- Prefix: ctrl+b (with ctrl+b>ctrl+b passthrough to the focused terminal)

rex.bind("ctrl+b>ctrl+b", "pane.send_key", { key = "ctrl+b" })
rex.bind("ctrl+b>shift+/", "client.key_hints.show")

-- Tabs
rex.bind("ctrl+b>c", "client.tab.new")
rex.bind("ctrl+b>shift+t", "client.tab.rename")
rex.bind("ctrl+b>shift+x", "client.tab.close")
rex.bind("ctrl+b>n", "client.tab.next")
rex.bind("ctrl+b>p", "client.tab.previous")
rex.bind("ctrl+b>1", "client.tab.goto", { index = 1 })
rex.bind("ctrl+b>2", "client.tab.goto", { index = 2 })
rex.bind("ctrl+b>3", "client.tab.goto", { index = 3 })
rex.bind("ctrl+b>4", "client.tab.goto", { index = 4 })
rex.bind("ctrl+b>5", "client.tab.goto", { index = 5 })
rex.bind("ctrl+b>6", "client.tab.goto", { index = 6 })
rex.bind("ctrl+b>7", "client.tab.goto", { index = 7 })
rex.bind("ctrl+b>8", "client.tab.goto", { index = 8 })
rex.bind("ctrl+b>9", "client.tab.goto", { index = 9 })

-- Panes
rex.bind("ctrl+b>v", "pane.split", { direction = "right" })
rex.bind("ctrl+b>-", "pane.split", { direction = "down" })
rex.bind("ctrl+b>x", "client.close")
rex.bind("ctrl+b>z", "pane.zoom")
rex.bind("ctrl+b>h", "pane.focus", { direction = "left" })
rex.bind("ctrl+b>j", "pane.focus", { direction = "down" })
rex.bind("ctrl+b>k", "pane.focus", { direction = "up" })
rex.bind("ctrl+b>l", "pane.focus", { direction = "right" })
rex.bind("ctrl+b>shift+h", "pane.move", { direction = "left" })
rex.bind("ctrl+b>shift+j", "pane.move", { direction = "down" })
rex.bind("ctrl+b>shift+k", "pane.move", { direction = "up" })
rex.bind("ctrl+b>shift+l", "pane.move", { direction = "right" })
rex.bind("ctrl+b>g", "pane.go_to")

-- Floating windows
rex.bind("ctrl+b>f", "pane.new_floating")
rex.bind("ctrl+b>shift+f", "pane.float")
rex.bind("ctrl+b>m", "pane.minimize_floating")
rex.bind("ctrl+b>shift+m", "pane.minimize_all_floating")

-- Sessions & App
rex.bind("ctrl+b>b", "client.sidebar.toggle")
rex.bind("ctrl+b>s", "client.settings")
rex.bind("ctrl+b>shift+n", "session.new")
rex.bind("ctrl+b>shift+w", "session.rename")
rex.bind("ctrl+b>shift+d", "session.close")
rex.bind("ctrl+b>q", "client.window.close")

-- Terminal
rex.bind("cmd+c", "pane.copy")
rex.bind("cmd+v", "pane.paste")
rex.bind("alt+backspace", "pane.send_key", { key = "ctrl+w" })
rex.bind("ctrl+b>shift+c", "pane.copy_mode.enter")

-- Font size (ctrl instead of cmd)
rex.unbind("cmd+=", "client.font.increase")
rex.unbind("shift+cmd+=", "client.font.increase")
rex.unbind("cmd+-", "client.font.decrease")
rex.unbind("cmd+[Digit0]", "client.font.reset")
rex.bind("ctrl+=", "client.font.increase")
rex.bind("shift+ctrl+=", "client.font.increase")
rex.bind("ctrl+-", "client.font.decrease")
rex.bind("ctrl+0", "client.font.reset")

-- Plugins
require("rex-thumbs").setup({ key = false })
rex.bind("ctrl+b>space", "thumbs")

-- Private. Returns the floating layer that holds `block_id`, or the active window's focused block when
-- `block_id` is nil. Returns nil for a tiled layer or when no layer matches.
local function find_floating_layer(block_id)
	local view = rex.session.view{}
	if view == nil then return nil end
	local target = block_id
	if target == nil then
		for _, window in ipairs(view.windows or {}) do
			if window.window_id == view.active_window_id then
				target = window.focused_block_id
			end
		end
	end
	if target == nil then return nil end
	for _, window in ipairs(view.windows or {}) do
		for _, layer in ipairs(window.layers or {}) do
			for _, block in ipairs(layer.blocks or {}) do
				if block.block_id == target then
					if layer.kind == "floating" then return layer end
					return nil
				end
			end
		end
	end
	return nil
end

rex.action{
	name = "smart_resize",
	title = "Resize Floating Window or Pane",
	args = { direction = "string", amount = "number?" },
	repeats = true,
	run = function(ctx, args)
		local layer = find_floating_layer(ctx.block_id)
		if layer == nil then
			rex.client.queue("pane.resize", { direction = args.direction, amount = args.amount or 5 })
			return
		end
		local step = (args.amount or 5) / 100
		local x, y, w, h = layer.bounds[1], layer.bounds[2], layer.bounds[3], layer.bounds[4]
		if args.direction == "right" then
			w = math.min(w + step, 1)
			x = math.max(0, math.min(x, 1 - w))
		elseif args.direction == "left" then
			w = math.max(w - step, 0.2)
		elseif args.direction == "down" then
			h = math.min(h + step, 1)
			y = math.max(0, math.min(y, 1 - h))
		elseif args.direction == "up" then
			h = math.max(h - step, 0.2)
		end
		rex.session.resize_layer{ layer_id = layer.layer_id, bounds = { x, y, w, h } }
	end,
}

rex.action{
	name = "smart_move_or_resize",
	title = "Move Floating Window or Resize Pane",
	args = { direction = "string", amount = "number?" },
	repeats = true,
	run = function(ctx, args)
		local layer = find_floating_layer(ctx.block_id)
		if layer == nil then
			rex.client.queue("pane.resize", { direction = args.direction, amount = args.amount or 15 })
			return
		end
		local step = (args.amount or 5) / 100
		local x, y, w, h = layer.bounds[1], layer.bounds[2], layer.bounds[3], layer.bounds[4]
		if args.direction == "left" then
			x = math.max(0, math.min(x - step, 1 - w))
		elseif args.direction == "right" then
			x = math.max(0, math.min(x + step, 1 - w))
		elseif args.direction == "up" then
			y = math.max(0, math.min(y - step, 1 - h))
		elseif args.direction == "down" then
			y = math.max(0, math.min(y + step, 1 - h))
		end
		rex.session.resize_layer{ layer_id = layer.layer_id, bounds = { x, y, w, h } }
	end,
}

rex.action{
	name = "smart_balance",
	title = "Reset Floating Window or Balance Splits",
	run = function(ctx, args)
		local layer = find_floating_layer(ctx.block_id)
		if layer == nil then
			rex.client.queue("pane.balance")
			return
		end
		rex.session.resize_layer{ layer_id = layer.layer_id, bounds = { 0.1, 0.1, 0.8, 0.8 } }
	end,
}

-- Resize mode: exclusive, so typing does not reach the terminal while it is active.
rex.mode("resize", { exclusive = true })
rex.bind("ctrl+b>r", "client.mode.enter", { name = "resize" })

rex.bind("resize/h", "smart_resize", { direction = "left" })
rex.bind("resize/left", "smart_resize", { direction = "left" })
rex.bind("resize/j", "smart_resize", { direction = "down" })
rex.bind("resize/down", "smart_resize", { direction = "down" })
rex.bind("resize/k", "smart_resize", { direction = "up" })
rex.bind("resize/up", "smart_resize", { direction = "up" })
rex.bind("resize/l", "smart_resize", { direction = "right" })
rex.bind("resize/right", "smart_resize", { direction = "right" })

rex.bind("resize/shift+h", "smart_move_or_resize", { direction = "left" })
rex.bind("resize/shift+left", "smart_move_or_resize", { direction = "left" })
rex.bind("resize/shift+j", "smart_move_or_resize", { direction = "down" })
rex.bind("resize/shift+down", "smart_move_or_resize", { direction = "down" })
rex.bind("resize/shift+k", "smart_move_or_resize", { direction = "up" })
rex.bind("resize/shift+up", "smart_move_or_resize", { direction = "up" })
rex.bind("resize/shift+l", "smart_move_or_resize", { direction = "right" })
rex.bind("resize/shift+right", "smart_move_or_resize", { direction = "right" })

rex.bind("resize/=", "smart_balance")
rex.bind("resize/0", "smart_balance")
rex.bind("resize/enter", "client.mode.exit")
rex.bind("resize/q", "client.mode.exit")

-- Resume rules
local state = os.getenv("XDG_STATE_HOME") or (os.getenv("HOME") .. "/.local/state")
rex.set("resume.trust", {
	nvim = {
		command = { "nvim", "-S", rex.match.under(state .. "/nvim/osc7577") },
		flags = { ["-S"] = { "drop", values = 1 } },
	},
	lazygit = {
		command = { "lazygit" },
		flags = {
			["-p"] = { "keep", values = 1 },
			["--path"] = { "keep", values = 1 },
			["-f"] = { "keep", values = 1 },
			["--filter"] = { "keep", values = 1 },
			["-w"] = { "keep", values = 1 },
			["--work-tree"] = { "keep", values = 1 },
			["-g"] = { "keep", values = 1 },
			["--git-dir"] = { "keep", values = 1 },
			["-sm"] = { "keep", values = 1 },
			["--screen-mode"] = { "keep", values = 1 },
		},
		detect = true,
	},
	yazi = {
		command = { "yazi" },
		detect = true,
	},
	yazi_path = {
		command = { "yazi", rex.match.any },
		detect = true,
	},
})
