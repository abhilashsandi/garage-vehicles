"""Writes the vehicles team's screen files. Run once; the JSON files are the source after that."""
import json, os

def put(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf8', newline='\n') as f:
        json.dump(obj, f, indent=2)
        f.write('\n')

S = lambda p: {"$state": p}
B = lambda p: {"$bindState": p}

# ---- vehicles.list ----
put('screens/vehicles/vehicles.list.json', {
  "id": "vehicles.list", "title": "Vehicles", "permission": "vehicles:read",
  "params": {"search": {"type": "text"}, "status": {"type": "choice", "choices": ["active", "in_service", "retired"]}, "after": {"type": "text"}},
  "query": "query ($search: String, $status: VehicleStatus, $after: String) { vehicles(search: $search, status: $status, first: 20, after: $after) { rows { id name vin status odometer } next } }",
  "layout": {
    "root": "page",
    "state": {"form": {"search": S("/params/search"), "status": S("/params/status")}},
    "elements": {
      "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "filters", "empty", "table", "pager"]},
      "head": {"type": "Stack", "props": {"direction": "horizontal", "gap": "md"}, "children": ["title", "add"]},
      "title": {"type": "Heading", "props": {"text": "Vehicles", "subtitle": "Every vehicle you look after."}},
      "add": {"type": "Link", "props": {"label": "Add a vehicle", "screen": "vehicles.add"}, "requires": "vehicles:write"},
      "filters": {"type": "Form", "props": {"submitLabel": "Search"}, "children": ["search", "status"], "on": {"submit": {"action": "setParams", "params": {"params": {"search": S("/form/search"), "status": S("/form/status")}}}}},
      "search": {"type": "TextField", "props": {"name": "search", "label": "Search by name or VIN", "value": B("/form/search")}},
      "status": {"type": "Select", "props": {"name": "status", "label": "Status", "value": B("/form/status"), "options": [{"value": "", "label": "All"}, {"value": "active", "label": "Active"}, {"value": "in_service", "label": "In service"}, {"value": "retired", "label": "Retired"}]}},
      "empty": {"type": "EmptyState", "props": {"title": "No vehicles match", "message": "Change the search, or add a vehicle."}, "visible": {"$state": "/vehicles/rows", "empty": True}},
      "table": {"type": "DataTable", "props": {"rows": S("/vehicles/rows"), "columns": [{"field": "name", "label": "Vehicle"}, {"field": "vin", "label": "VIN"}, {"field": "status", "label": "Status"}, {"field": "odometer", "label": "Odometer", "format": "distance"}], "open": {"screen": "vehicles.detail", "idField": "id", "param": "id"}}, "visible": {"$state": "/vehicles/rows", "empty": False}},
      "pager": {"type": "Pager", "props": {"next": S("/vehicles/next")}, "visible": {"$state": "/vehicles/next"}},
    },
  },
})

# ---- vehicles.detail (and the manager variant) ----
detail_query = "query ($id: ID!) { vehicle(id: $id) { id version name vin make model year status odometer {EXTRA} specs { bodyClass fuel cylinders drive recorded } driver { id name {LICENSE} } recalls(first: 5) { id title component reportedOn } serviceRequests(first: 5) { id title status requestedOn } } }"

def detail(manager):
    extra = "costPerMile" if manager else ""
    lic = "licenseNumber" if manager else ""
    elements = {
      "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "vin", "facts", "recalls", "requests"] + (["actions"] if manager else [])},
      "head": {"type": "Heading", "props": {"text": S("/vehicle/name"), "subtitle": S("/vehicle/vin")}},
      "vin": {"type": "VinCard", "props": {"vin": S("/vehicle/vin"), "make": S("/vehicle/make"), "model": S("/vehicle/model"), "year": S("/vehicle/year")}},
      "facts": {"type": "Grid", "props": {"minWidth": "narrow"}, "children": ["status", "odometer", "fuel", "drive", "driver"] + (["cost"] if manager else [])},
      "status": {"type": "Stat", "props": {"label": "Status", "value": S("/vehicle/status")}},
      "odometer": {"type": "Stat", "props": {"label": "Odometer", "value": S("/vehicle/odometer"), "format": "distance"}},
      "fuel": {"type": "Stat", "props": {"label": "Fuel", "value": S("/vehicle/specs/fuel"), "detail": S("/vehicle/specs/bodyClass")}},
      "drive": {"type": "Stat", "props": {"label": "Engine", "value": S("/vehicle/specs/cylinders"), "detail": S("/vehicle/specs/drive")}},
      "driver": {"type": "Stat", "props": {"label": "Driver", "value": S("/vehicle/driver/name")}},
      "recalls": {"type": "DataList", "props": {"title": "Safety recalls", "rows": S("/vehicle/recalls"), "primary": "title", "secondary": {"field": "reportedOn", "format": "date"}, "empty": "No recalls for this vehicle."}},
      "requests": {"type": "DataList", "props": {"title": "Service requests", "rows": S("/vehicle/serviceRequests"), "primary": "title", "secondary": {"field": "requestedOn", "format": "date"}, "badge": "status", "empty": "No service requests yet."}},
    }
    if manager:
        elements["cost"] = {"type": "Stat", "props": {"label": "Cost per mile", "value": S("/vehicle/costPerMile"), "format": "money"}, "flag": "vehicles-manager-costs", "requires": "vehicles:write"}
        elements["actions"] = {"type": "Stack", "props": {"direction": "horizontal"}, "children": ["service", "retire"]}
        elements["service"] = {"type": "Link", "props": {"label": "Ask for service", "screen": "upkeep.request", "params": {"vehicleId": S("/vehicle/id")}}}
        elements["retire"] = {"type": "Form", "props": {"submitLabel": "Retire this vehicle"}, "on": {"submit": {"action": "submit", "params": {"name": "retire"}}}, "requires": "vehicles:write", "children": []}
        del elements["retire"]["children"]
    else:
        elements["page"]["children"].append("service")
        elements["service"] = {"type": "Link", "props": {"label": "Ask for service", "screen": "upkeep.request", "params": {"vehicleId": S("/vehicle/id")}}}
    doc = {
      "id": "vehicles.detail", "title": "Vehicle", "permission": "vehicles:read",
      "params": {"id": {"type": "id", "required": True}},
      "query": detail_query.replace("{EXTRA}", extra).replace("{LICENSE}", lic).replace("  ", " "),
      "layout": {"root": "page", "elements": elements},
    }
    if manager:
        doc["variant"] = "manager"
        doc["actions"] = {"retire": {"mutation": "mutation ($input: RetireVehicleInput!) { retireVehicle(input: $input) { vehicle { id } problems { field message } } }", "permission": "vehicles:write", "then": {"navigate": {"screen": "vehicles.list"}, "message": "Vehicle retired"}}}
        doc["layout"]["state"] = {"form": {"id": S("/params/id")}}
    return doc

put('screens/vehicles/vehicles.detail.json', detail(False))
put('screens/vehicles/vehicles.detail~manager.json', detail(True))

# ---- vehicles.add ----
put('screens/vehicles/vehicles.add.json', {
  "id": "vehicles.add", "title": "Add a vehicle", "permission": "vehicles:write",
  "actions": {"add": {"mutation": "mutation ($input: AddVehicleInput!) { addVehicle(input: $input) { vehicle { id } problems { field message } } }", "permission": "vehicles:write", "then": {"navigate": {"screen": "vehicles.detail", "params": {"id": {"$result": "vehicle.id"}}}, "message": "Vehicle added"}}},
  "layout": {
    "root": "page", "state": {"form": {"vin": "", "name": "", "odometer": 0}},
    "elements": {
      "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "form"]},
      "head": {"type": "Heading", "props": {"text": "Add a vehicle", "subtitle": "Type the VIN. We look up the make, model and year."}},
      "form": {"type": "Form", "props": {"submitLabel": "Add vehicle"}, "children": ["vin", "name", "odometer"], "on": {"submit": {"action": "submit", "params": {"name": "add"}}}},
      "vin": {"type": "TextField", "props": {"name": "vin", "label": "VIN", "help": "17 letters and numbers.", "value": B("/form/vin"), "maxLength": 17}},
      "name": {"type": "TextField", "props": {"name": "name", "label": "Name (optional)", "help": "Leave empty to use the year, make and model.", "value": B("/form/name"), "maxLength": 60}},
      "odometer": {"type": "NumberField", "props": {"name": "odometer", "label": "Odometer, in miles", "value": B("/form/odometer"), "min": 0}},
    },
  },
})

# ---- vehicles.mine ----
put('screens/vehicles/vehicles.mine.json', {
  "id": "vehicles.mine", "title": "My vehicle", "permission": "vehicles:read",
  "query": "{ myVehicle { id name vin status odometer recalls(first: 3) { id title reportedOn } } }",
  "layout": {
    "root": "page",
    "elements": {
      "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "none", "facts", "recalls", "service"]},
      "head": {"type": "Heading", "props": {"text": "My vehicle"}},
      "none": {"type": "EmptyState", "props": {"title": "No vehicle yet", "message": "Ask your manager to assign you one."}, "visible": {"$state": "/myVehicle", "empty": True}},
      "facts": {"type": "Card", "props": {"title": S("/myVehicle/name")}, "children": ["status", "odometer"], "visible": {"$state": "/myVehicle", "empty": False}},
      "status": {"type": "Stat", "props": {"label": "Status", "value": S("/myVehicle/status")}},
      "odometer": {"type": "Stat", "props": {"label": "Odometer", "value": S("/myVehicle/odometer"), "format": "distance"}},
      "recalls": {"type": "DataList", "props": {"title": "Safety recalls", "rows": S("/myVehicle/recalls"), "primary": "title", "secondary": {"field": "reportedOn", "format": "date"}, "empty": "No recalls for this vehicle."}, "visible": {"$state": "/myVehicle", "empty": False}},
      "service": {"type": "Link", "props": {"label": "Ask for service", "screen": "upkeep.request", "params": {"vehicleId": S("/myVehicle/id")}}, "visible": {"$state": "/myVehicle", "empty": False}},
    },
  },
})

# ---- vehicles.help (no data) ----
put('screens/vehicles/vehicles.help.json', {
  "id": "vehicles.help", "title": "Help",
  "layout": {"root": "page", "elements": {
    "page": {"type": "Stack", "props": {"gap": "md"}, "children": ["head", "a", "b"]},
    "head": {"type": "Heading", "props": {"text": "Help", "subtitle": "How this works"}},
    "a": {"type": "Text", "props": {"text": "Every page here is a layout stored on the server and filled with data from the teams that own it."}},
    "b": {"type": "Text", "props": {"text": "A team can change its pages and publish them without anyone releasing the app.", "tone": "muted"}},
  }},
})

# ---- drivers ----
put('screens/drivers/drivers.list.json', {
  "id": "drivers.list", "title": "Drivers", "permission": "drivers:read",
  "params": {"after": {"type": "text"}},
  "query": "query ($after: String) { drivers(first: 20, after: $after) { rows { id name licenseNumber } next } }",
  "layout": {"root": "page", "elements": {
    "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "table", "pager"]},
    "head": {"type": "Heading", "props": {"text": "Drivers"}},
    "table": {"type": "DataTable", "props": {"rows": S("/drivers/rows"), "columns": [{"field": "name", "label": "Name"}, {"field": "licenseNumber", "label": "License number"}], "open": {"screen": "drivers.detail", "idField": "id", "param": "id"}}},
    "pager": {"type": "Pager", "props": {"next": S("/drivers/next")}, "visible": {"$state": "/drivers/next"}},
  }},
})
put('screens/drivers/drivers.detail.json', {
  "id": "drivers.detail", "title": "Driver", "permission": "drivers:read",
  "params": {"id": {"type": "id", "required": True}},
  "query": "query ($id: ID!) { driver(id: $id) { id name licenseNumber vehicle { id name } } }",
  "layout": {"root": "page", "elements": {
    "page": {"type": "Stack", "props": {"gap": "lg"}, "children": ["head", "facts"]},
    "head": {"type": "Heading", "props": {"text": S("/driver/name")}},
    "facts": {"type": "Grid", "props": {"minWidth": "narrow"}, "children": ["license", "vehicle"]},
    "license": {"type": "Stat", "props": {"label": "License number", "value": S("/driver/licenseNumber")}, "requires": "drivers:license"},
    "vehicle": {"type": "Stat", "props": {"label": "Vehicle", "value": S("/driver/vehicle/name")}},
  }},
})
print('screens written')
