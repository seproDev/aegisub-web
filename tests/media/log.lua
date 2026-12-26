script_name = "Long log"

aegisub.register_macro("Long log", "", function()
	for i = 1, 60 do aegisub.log("line %d\n", i) end
end)
