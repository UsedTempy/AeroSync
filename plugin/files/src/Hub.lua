--[[
	Talks to the sync helper running on this PC, and remembers which project a
	place belongs to.

	The helper only listens on localhost. The plugin can ask it two things:
	which projects exist and which are running, and to start one. It can never
	send a path or a command, only a project id the helper already knows.
]]

local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local ServerStorage = game:GetService("ServerStorage")

local Rojo = script:FindFirstAncestor("Rojo")
local Plugin = Rojo.Plugin
local Packages = Rojo.Packages

local Log = require(Packages.Log)
local Promise = require(Packages.Promise)

local ApiContext = require(Plugin.ApiContext)
local Brand = require(Plugin.Brand)
local Config = require(Plugin.Config)

local HUB_URL = string.format("http://localhost:%d", Brand.hubPort)
local SAVED_PROJECT_NAME = string.format("__%s_Project", Brand.key)
-- The helper always identifies itself with this word, whatever the brand is.
local HUB_APP_ID = "AeroSync"
local MANUAL_ID = "manual"

local Hub = {}

Hub.MANUAL_ID = MANUAL_ID

local function request(method: string, path: string, body: { [string]: any }?)
	return Promise.new(function(resolve, reject)
		coroutine.wrap(function()
			local success, response = pcall(function()
				return HttpService:RequestAsync({
					Url = HUB_URL .. path,
					Method = method,
					Headers = if body ~= nil then { ["Content-Type"] = "application/json" } else nil,
					Body = if body ~= nil then HttpService:JSONEncode(body) else nil,
				})
			end)

			if not success then
				reject(tostring(response))
				return
			end

			local decodedOk, decoded = pcall(function()
				return HttpService:JSONDecode(response.Body)
			end)

			resolve({
				code = response.StatusCode,
				json = if decodedOk then decoded else nil,
			})
		end)()
	end)
end

-- Keeps only well-formed entries, so nothing odd from the network reaches the UI.
local function sanitizeProjects(raw: any)
	local projects = {}
	if type(raw) ~= "table" then
		return projects
	end

	for _, item in raw do
		if type(item) == "table" and type(item.id) == "string" and type(item.name) == "string" then
			local port = if type(item.port) == "number" then math.floor(item.port) else nil
			local state = if item.state == "running" and port ~= nil
				then "running"
				elseif item.state == "starting" then "starting"
				else "stopped"

			table.insert(projects, {
				id = item.id,
				name = item.name,
				folder = if type(item.folder) == "string" then item.folder else "",
				state = state,
				port = port,
				lastError = if type(item.lastError) == "string" then item.lastError else nil,
			})
		end
	end

	table.sort(projects, function(a, b)
		local aRunning = a.state ~= "stopped"
		local bRunning = b.state ~= "stopped"
		if aRunning ~= bRunning then
			return aRunning
		end
		if a.name ~= b.name then
			return a.name:lower() < b.name:lower()
		end
		return a.folder:lower() < b.folder:lower()
	end)

	return projects
end

-- When the helper isn't running, a plain `rojo serve` on Rojo's default port
-- can still be picked.
local function findManualServer()
	local apiContext = ApiContext.new(string.format("http://%s:%s", Config.defaultHost, Config.defaultPort))

	return apiContext
		:connect()
		:andThen(function(serverInfo)
			apiContext:disconnect()
			return {
				{
					id = MANUAL_ID,
					name = tostring(serverInfo.projectName),
					folder = "",
					state = "running",
					port = tonumber(Config.defaultPort),
					isManual = true,
				},
			}
		end)
		:catch(function()
			apiContext:disconnect()
			return {}
		end)
end

--[[
	Resolves with { hubOnline: boolean, projects: { ... } }. Never rejects.
]]
function Hub.fetchProjects()
	return request("GET", "/api/projects")
		:andThen(function(result)
			local json = result.json
			if result.code == 200 and type(json) == "table" and json.app == HUB_APP_ID then
				return {
					hubOnline = true,
					projects = sanitizeProjects(json.projects),
				}
			end
			return Promise.reject("Not the sync helper")
		end)
		:catch(function(err)
			Log.trace("Sync helper not reachable: {}", tostring(err))
			return findManualServer():andThen(function(projects)
				return {
					hubOnline = false,
					projects = projects,
				}
			end)
		end)
end

--[[
	Asks the helper to start a project. Resolves once Rojo is answering,
	rejects with a readable message otherwise.
]]
function Hub.launch(projectId: string)
	return request("POST", "/api/start", { id = projectId }):andThen(function(result)
		local json = result.json
		if result.code == 200 and type(json) == "table" and json.ok == true then
			return json.project
		end

		local message = if type(json) == "table" and type(json.error) == "string"
			then json.error
			else string.format("The %s helper did not answer.", Brand.name)
		return Promise.reject(message)
	end, function()
		return Promise.reject(string.format("%s is not running. Open a project in VS Code to start it.", Brand.name))
	end)
end

--[[
	The project this place was last synced with, saved inside the place itself
	as a StringValue in ServerStorage.
]]
function Hub.getSavedProject(): { name: string, id: string? }?
	local value = ServerStorage:FindFirstChild(SAVED_PROJECT_NAME)
	if value == nil or not value:IsA("StringValue") or value.Value == "" then
		return nil
	end

	local id = value:GetAttribute("ProjectId")

	return {
		name = value.Value,
		id = if type(id) == "string" and id ~= "" then id else nil,
	}
end

function Hub.saveProject(name: string, id: string?)
	if not RunService:IsEdit() then
		return
	end
	if id == MANUAL_ID then
		id = nil
	end

	local success, err = pcall(function()
		local value = ServerStorage:FindFirstChild(SAVED_PROJECT_NAME)
		if value ~= nil and not value:IsA("StringValue") then
			value = nil
		end

		if value == nil then
			local created = Instance.new("StringValue")
			created.Name = SAVED_PROJECT_NAME
			created.Value = name
			created:SetAttribute("ProjectId", id)
			created.Parent = ServerStorage
			return
		end

		-- Only write when something changed, so connecting doesn't mark the
		-- place as edited every time.
		if value.Value ~= name then
			value.Value = name
		end
		if value:GetAttribute("ProjectId") ~= id then
			value:SetAttribute("ProjectId", id)
		end
	end)

	if not success then
		Log.warn("Could not save the project for this place: {}", tostring(err))
	end
end

--[[
	Finds the saved project in a project list: by id first, then by name.
]]
function Hub.findSaved(projects, saved: { name: string, id: string? }?)
	if saved == nil then
		return nil
	end

	if saved.id ~= nil then
		for _, project in projects do
			if project.id == saved.id then
				return project
			end
		end
	end

	for _, project in projects do
		if project.name == saved.name then
			return project
		end
	end

	return nil
end

--[[
	Which project to show selected when nothing is picked yet: the place's own
	project when it is in the list, otherwise the only running one. With several
	candidates and no saved project, nothing is preselected on purpose.
]]
function Hub.pickDefault(projects, saved: { name: string, id: string? }?): string?
	local savedProject = Hub.findSaved(projects, saved)
	if savedProject ~= nil then
		return savedProject.id
	end
	if saved ~= nil then
		return nil
	end

	local running = nil
	for _, project in projects do
		if project.state == "running" then
			if running ~= nil then
				return nil
			end
			running = project
		end
	end

	return if running ~= nil then running.id else nil
end

function Hub.findById(projects, id: string?)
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

return Hub
