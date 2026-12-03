local Rojo = script:FindFirstAncestor("Rojo")
local Plugin = Rojo.Plugin
local Packages = Rojo.Packages

local Roact = require(Packages.Roact)

local Brand = require(Plugin.Brand)
local Theme = require(Plugin.App.Theme)
local BorderedContainer = require(Plugin.App.Components.BorderedContainer)
local Dropdown = require(Plugin.App.Components.Dropdown)
local TextButton = require(Plugin.App.Components.TextButton)
local Header = require(Plugin.App.Components.Header)
local Tooltip = require(Plugin.App.Components.Tooltip)

local PICKER_HEIGHT = 34
local PICK_PROMPT = "Pick a project"
local MAX_STATUS_LENGTH = 140

local e = Roact.createElement

local function findProject(projects, id)
	if id == nil then
		return nil
	end
	for _, project in projects do
		if project.id == id then
			return project
		end
	end
	return nil
end

-- Turns the project list into dropdown labels. The dropdown uses the label as a
-- key, so every label has to be unique.
local function buildOptions(projects)
	local nameCounts = {}
	for _, project in projects do
		nameCounts[project.name] = (nameCounts[project.name] or 0) + 1
	end

	local labels = {}
	local idByLabel = {}
	local labelById = {}

	for _, project in projects do
		local title = project.name
		if nameCounts[title] > 1 and project.folder ~= "" then
			title = string.format("%s (%s)", title, project.folder)
		end

		local suffix = if project.state == "running"
			then tostring(project.port)
			elseif project.state == "starting" then "starting"
			else "not running"

		local label = string.format("%s  ·  %s", title, suffix)
		local unique = label
		local n = 2
		while idByLabel[unique] ~= nil do
			unique = string.format("%s (%d)", label, n)
			n += 1
		end

		table.insert(labels, unique)
		idByLabel[unique] = project.id
		labelById[project.id] = unique
	end

	return labels, idByLabel, labelById
end

local function firstLine(text: string): string
	local line = string.match(text, "^[^\r\n]*") or text
	if #line > MAX_STATUS_LENGTH then
		line = string.sub(line, 1, MAX_STATUS_LENGTH) .. "..."
	end
	return line
end

-- The one line under the dropdown: what is going on, or what to do next.
-- Returns the text and whether it is a warning.
local function getStatus(props, selected): (string?, boolean)
	if props.launching then
		return string.format("Starting %s...", if selected then selected.name else "project"), false
	end

	if props.launchError ~= nil and props.launchError ~= "" then
		return firstLine(props.launchError), true
	end

	if props.hubOnline == nil then
		return "Looking for projects...", false
	end

	if #props.projects == 0 then
		if props.hubOnline then
			return "No projects yet. Open one in VS Code to add it.", false
		end
		return string.format("%s isn't running. Open a project in VS Code to start it.", Brand.name), false
	end

	if selected == nil then
		return nil, false
	end

	local saved = props.savedProject
	if saved ~= nil and saved.name ~= selected.name then
		return string.format("This place was last synced with '%s'.", saved.name), true
	end

	if selected.state == "stopped" then
		if selected.lastError ~= nil then
			return "Stopped: " .. firstLine(selected.lastError), true
		end
		return "Not running. Launch starts it.", false
	end

	if selected.isManual then
		return "Started by hand with rojo serve.", false
	end

	return nil, false
end

local function StatusText(props)
	return Theme.with(function(theme)
		return e("TextLabel", {
			Text = props.text,
			FontFace = theme.Font.Main,
			TextSize = theme.TextSize.Small,
			TextColor3 = if props.isWarning then theme.Diff.Warning else theme.Header.VersionColor,
			TextTransparency = props.transparency,
			TextWrapped = true,
			TextXAlignment = Enum.TextXAlignment.Left,
			TextYAlignment = Enum.TextYAlignment.Top,

			Size = UDim2.new(1, 0, 0, 0),
			AutomaticSize = Enum.AutomaticSize.Y,
			LayoutOrder = props.layoutOrder,
			BackgroundTransparency = 1,
		})
	end)
end

local function EmptyPicker(props)
	return Theme.with(function(theme)
		return e(BorderedContainer, {
			transparency = props.transparency,
			size = UDim2.new(1, 0, 1, 0),
		}, {
			Text = e("TextLabel", {
				Text = "No projects",
				FontFace = theme.Font.Main,
				TextSize = theme.TextSize.Body,
				TextColor3 = theme.AddressEntry.PlaceholderColor,
				TextTransparency = props.transparency,
				TextXAlignment = Enum.TextXAlignment.Left,

				Size = UDim2.new(1, -12, 1, 0),
				Position = UDim2.new(0, 12, 0, 0),
				BackgroundTransparency = 1,
			}),
		})
	end)
end

local NotConnectedPage = Roact.Component:extend("NotConnectedPage")

function NotConnectedPage:render()
	local props = self.props
	-- Everything about the picker arrives in one table (see App:getHubPageProps).
	local hub = props.hub or {}
	local projects = hub.projects or {}

	local labels, idByLabel, labelById = buildOptions(projects)
	local selected = findProject(projects, hub.selectedId)
	local statusText, statusIsWarning = getStatus(
		{
			projects = projects,
			hubOnline = hub.hubOnline,
			savedProject = hub.savedProject,
			launching = hub.launching,
			launchError = hub.launchError,
		},
		selected
	)

	local isRunning = selected ~= nil and selected.state == "running"
	local actionText = if hub.launching or (selected ~= nil and selected.state == "starting")
		then "Starting"
		elseif selected ~= nil and not isRunning then "Launch"
		else "Connect"
	local actionTip = if actionText == "Launch"
		then "Start syncing this project"
		elseif actionText == "Starting" then "Waiting for the project to start"
		else "Connect to the selected project"

	return Roact.createFragment({
		Header = e(Header, {
			transparency = props.transparency,
			layoutOrder = 1,
		}),

		Picker = e("Frame", {
			Size = UDim2.new(1, 0, 0, PICKER_HEIGHT),
			LayoutOrder = 2,
			BackgroundTransparency = 1,
			-- Above the status line and the buttons, so the open list covers them.
			ZIndex = 3,
		}, {
			Dropdown = if #labels > 0
				then e(Dropdown, {
					size = UDim2.new(1, 0, 1, 0),
					options = labels,
					active = if selected ~= nil then labelById[selected.id] else PICK_PROMPT,
					locked = hub.launching,
					lockedTooltip = "Starting a project...",
					transparency = props.transparency,
					onClick = function(label)
						local id = idByLabel[label]
						if id ~= nil and hub.onSelectProject ~= nil then
							hub.onSelectProject(id)
						end
					end,
				})
				else e(EmptyPicker, {
					transparency = props.transparency,
				}),
		}),

		Status = if statusText ~= nil
			then e(StatusText, {
				text = statusText,
				isWarning = statusIsWarning,
				transparency = props.transparency,
				layoutOrder = 3,
			})
			else nil,

		Buttons = e("Frame", {
			Size = UDim2.new(1, 0, 0, 34),
			LayoutOrder = 4,
			BackgroundTransparency = 1,
			ZIndex = 2,
		}, {
			Settings = e(TextButton, {
				text = "Settings",
				style = "Bordered",
				transparency = props.transparency,
				layoutOrder = 1,
				onClick = props.onNavigateSettings,
			}, {
				Tip = e(Tooltip.Trigger, {
					text = "View and modify plugin settings",
				}),
			}),

			Connect = e(TextButton, {
				text = actionText,
				style = "Solid",
				transparency = props.transparency,
				layoutOrder = 2,
				onClick = props.onConnect,
			}, {
				Tip = e(Tooltip.Trigger, {
					text = actionTip,
				}),
			}),

			Layout = e("UIListLayout", {
				HorizontalAlignment = Enum.HorizontalAlignment.Right,
				FillDirection = Enum.FillDirection.Horizontal,
				SortOrder = Enum.SortOrder.LayoutOrder,
				Padding = UDim.new(0, 10),
			}),
		}),

		Layout = e("UIListLayout", {
			HorizontalAlignment = Enum.HorizontalAlignment.Center,
			VerticalAlignment = Enum.VerticalAlignment.Center,
			FillDirection = Enum.FillDirection.Vertical,
			SortOrder = Enum.SortOrder.LayoutOrder,
			Padding = UDim.new(0, 10),
		}),

		Padding = e("UIPadding", {
			PaddingLeft = UDim.new(0, 20),
			PaddingRight = UDim.new(0, 20),
		}),
	})
end

return NotConnectedPage
