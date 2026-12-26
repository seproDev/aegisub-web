script_name = "Dialog test"
aegisub.register_macro(script_name, "", function(subs, sel)
	local items = {"Keep all", "Remove all"}
	local _, result = aegisub.dialog.display({
		-- Desktop toolkits find the default regardless of case, and scripts rely on it
		{class = "dropdown", name = "mode", items = items, value = "Keep All", x = 0, y = 0, width = 1, height = 1},
	})
	local line = subs[sel[1]]
	line.effect = result.mode
	subs[sel[1]] = line
end)
