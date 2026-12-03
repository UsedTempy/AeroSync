--[[
	The project picker's logic, added onto the plugin's App component.

	Kept in its own file so the changes to Rojo's own App/init.lua stay small:
	that file only calls into the functions installed here.

	It asks the sync helper what is being served, lets the user pick a project,
	launches it when it isn't running, and connects to it. Connecting is always
	the user's own click.
]]

local RunService = game:GetService("RunService")

local Rojo = script:FindFirstAncestor("Rojo")
local Plugin = Rojo.Plugin
local Packages = Rojo.Packages

local Roact = require(Packages.Roact)
local Log = require(Packages.Log)
local Promise = require(Packages.Promise)

local ApiContext = require(Plugin.ApiContext)
local Brand = require(Plugin.Brand)
local Config = require(Plugin.Config)
local Hub = require(Plugin.Hub)

local POLL_SECONDS = 3

local HubMixin = {}

function HubMixin.install(App, AppStatus)
	-- Called at the end of App:init.
	function App:initHub()
		-- The host and port are filled in from the picked project at the moment
		-- of connecting. Ports change between runs, so a remembered port is
		-- never reused.
		self.setHost("")
		self.setPort("")
		self.connectingProjectId = nil
		self.isUnmounted = false

		self:setState({
			projects = {},
			savedProject = Hub.getSavedProject(),
			launching = false,
			launchError = "",
		})

		if RunService:IsEdit() then
			self:startProjectPolling()
		end
	end

	-- Called at the start of App:willUnmount.
	function App:destroyHub()
		self.isUnmounted = true
		self:stopProjectPolling()
	end

	-- Called when a session reaches Connected. Remembers, inside the place,
	-- which project it belongs to.
	function App:onHubConnected(projectName: string)
		Hub.saveProject(projectName, self.connectingProjectId)
		self:setState({
			savedProject = Hub.getSavedProject() or Roact.None,
			launchError = "",
		})
	end

	-- What the connect page needs to draw the picker.
	function App:getHubPageProps()
		return {
			projects = self.state.projects,
			hubOnline = self.state.hubOnline,
			selectedId = self.state.selectedId,
			savedProject = self.state.savedProject,
			launching = self.state.launching,
			launchError = self.state.launchError,

			onSelectProject = function(id)
				self:selectProject(id)
			end,
		}
	end

	--[[
		Asks the helper what is being served and updates the dropdown. Keeps the
		current pick when it is still in the list; otherwise falls back to the
		project saved in this place.
	]]
	function App:refreshProjects()
		if self.isUnmounted or self.refreshingProjects then
			return Promise.resolve()
		end
		self.refreshingProjects = true

		return Hub.fetchProjects()
			:andThen(function(result)
				self.refreshingProjects = false
				if self.isUnmounted then
					return
				end

				local saved = Hub.getSavedProject()
				local selectedId = self.state.selectedId
				if Hub.findById(result.projects, selectedId) == nil then
					selectedId = Hub.pickDefault(result.projects, saved)
				end

				self:setState({
					projects = result.projects,
					hubOnline = result.hubOnline,
					selectedId = selectedId or Roact.None,
					savedProject = saved or Roact.None,
				})
			end)
			:catch(function(err)
				self.refreshingProjects = false
				Log.trace("Could not refresh the project list: {}", tostring(err))
			end)
	end

	function App:startProjectPolling()
		if self.projectPollingThread ~= nil then
			return
		end

		self.projectPollingThread = task.spawn(function()
			self:refreshProjects()
			while task.wait(POLL_SECONDS) do
				-- Only ask while the panel is open on the connect page.
				if self.state.guiEnabled and self.state.appStatus == AppStatus.NotConnected then
					self:refreshProjects()
				end
			end
		end)
	end

	function App:stopProjectPolling()
		if self.projectPollingThread ~= nil then
			pcall(task.cancel, self.projectPollingThread)
			self.projectPollingThread = nil
		end
	end

	function App:getSelectedProject()
		return Hub.findById(self.state.projects, self.state.selectedId)
	end

	function App:selectProject(id: string)
		self:setState({
			selectedId = id,
			launchError = "",
		})
	end

	--[[
		Asks the helper to start the picked project. It does not connect
		afterwards: connecting is always its own click.
	]]
	function App:launchSelected()
		local project = self:getSelectedProject()
		if project == nil or self.state.launching then
			return
		end
		if project.isManual then
			return
		end

		self:setState({
			launching = true,
			launchError = "",
		})

		Hub.launch(project.id)
			:andThen(function()
				if self.isUnmounted then
					return
				end
				self:setState({
					launching = false,
				})
				return self:refreshProjects()
			end)
			:catch(function(err)
				Log.warn("{} could not start '{}': {}", Brand.name, project.name, tostring(err))
				if self.isUnmounted then
					return
				end
				self:setState({
					launching = false,
					launchError = tostring(err),
				})
				self:refreshProjects()
			end)
	end

	--[[
		What the Connect button does. A project that is not running gets
		launched; a running one gets connected to.
	]]
	function App:connectSelected()
		if self.state.launching then
			return
		end

		local project = self:getSelectedProject()
		if project == nil then
			self:addNotification({
				text = string.format("Pick a project in the %s panel first.", Brand.name),
				timeout = 5,
			})
			return
		end

		if project.state ~= "running" or project.port == nil then
			self:launchSelected()
			return
		end

		self.setHost(Config.defaultHost)
		self.setPort(tostring(project.port))
		self.connectingProjectId = project.id

		self:startSession()
	end

	--[[
		Replaces Rojo's own findActiveServer. Looks for a running server that
		belongs to this place, meaning the project saved in the place is being
		served right now. The sync reminder and auto-reconnect use it, so
		neither can point at another project.
	]]
	function App:findActiveServer()
		local saved = Hub.getSavedProject()
		if saved == nil then
			return Promise.reject("This place has no saved project")
		end

		return Hub.fetchProjects():andThen(function(result)
			local project = Hub.findSaved(result.projects, saved)
			if project == nil or project.state ~= "running" or project.port == nil then
				return Promise.reject("The project for this place is not being served")
			end

			local host, port = Config.defaultHost, tostring(project.port)
			local baseUrl = string.format("http://%s:%s", host, port)

			Log.trace("Checking for active sync server at {}", baseUrl)

			local apiContext = ApiContext.new(baseUrl)
			return apiContext:connect():andThen(function(serverInfo)
				apiContext:disconnect()

				if serverInfo.projectName ~= saved.name then
					return Promise.reject("A different project is being served on that port")
				end

				self.setHost(host)
				self.setPort(port)
				self.connectingProjectId = project.id

				return serverInfo, host, port
			end)
		end)
	end
end

return HubMixin
