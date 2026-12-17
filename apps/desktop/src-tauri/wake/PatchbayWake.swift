// One signed executable, launched by Patchbay as a bridge and by launchd as a daemon.
// The daemon accepts only the bridge's signing identity. The bridge also checks its parent.
import Foundation
import IOKit.pwr_mgt
import Security
import ServiceManagement

let appID = "dev.patchbay.desktop"
let serviceID = appID + ".wake"

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data(message.utf8))
  exit(1)
}

func signingIdentity() -> (String, String)? {
  var code: SecCode?
  var info: CFDictionary?
  var executable: SecStaticCode?
  guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
    SecCodeCopyStaticCode(code, [], &executable) == errSecSuccess, let executable,
    SecCodeCopySigningInformation(executable, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
      == errSecSuccess,
    let fields = info as? [String: Any],
    let team = fields[kSecCodeInfoTeamIdentifier as String] as? String,
    let identifier = fields[kSecCodeInfoIdentifier as String] as? String,
    team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil,
    identifier.range(of: "^[a-zA-Z0-9.-]+$", options: .regularExpression) != nil
  else { return nil }
  let prefix = "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\" and identifier "
  return (prefix + "\"\(identifier)\"", prefix + "\"\(appID)\"")
}

func verifyParent(_ identity: String) {
  var requirement: SecRequirement?
  var parent: SecCode?
  let pid = getppid()
  let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
  guard pid > 1,
    SecRequirementCreateWithString(identity as CFString, [], &requirement) == errSecSuccess,
    let requirement, SecCodeCopyGuestWithAttributes(nil, attributes, [], &parent) == errSecSuccess,
    let parent, SecCodeCheckValidity(parent, [], requirement) == errSecSuccess,
    getppid() == pid
  else { fail("Only Patchbay can request wakes.") }
}

@objc protocol WakeService {
  func change(_ id: String, at: Int64, schedule: Bool, reply: @escaping (String) -> Void)
}

final class Wakes: NSObject, NSXPCListenerDelegate, WakeService {
  let queue = DispatchQueue(label: serviceID)
  func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection)
    -> Bool
  {
    connection.exportedInterface = NSXPCInterface(with: WakeService.self)
    connection.exportedObject = self
    connection.resume()
    return true
  }

  func change(_ id: String, at: Int64, schedule: Bool, reply: @escaping (String) -> Void) {
    guard id.utf8.count == 32,
      id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      at > 0,
      let client = NSXPCConnection.current()
    else {
      reply("Invalid wake request.")
      return
    }
    let owner = "\(serviceID).\(client.effectiveUserIdentifier).\(id)"
    queue.async {
      let seconds = (at - 1) / 1000 + 1
      let date = Date(timeIntervalSince1970: TimeInterval(seconds))
      let type = kIOPMAutoWake as CFString
      if schedule && !(0...366 * 86400).contains(date.timeIntervalSinceNow) {
        reply("Invalid reset time.")
        return
      }
      let events = IOPMCopyScheduledPowerEvents()?.takeRetainedValue() as? [[String: Any]] ?? []
      let exists = events.contains { item in
        item[kIOPMPowerEventAppNameKey] as? String == owner
          && item[kIOPMPowerEventTypeKey] as? String == kIOPMAutoWake
          && item[kIOPMPowerEventTimeKey] as? Date == date
      }
      if exists == schedule {
        reply("")
        return
      }
      let result =
        schedule
        ? IOPMSchedulePowerEvent(date as CFDate, owner as CFString, type)
        : IOPMCancelScheduledPowerEvent(date as CFDate, owner as CFString, type)
      reply(result == kIOReturnSuccess ? "" : "macOS wake request failed (\(result)).")
    }
  }
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("Missing operation.") }
let action = args[1]
guard let (identity, parent) = signingIdentity() else {
  if action == "status" {
    print("unsupported")
    exit(0)
  }
  fail("Wake requires a signed Patchbay installation.")
}
if action == "daemon" {
  guard geteuid() == 0 && getppid() == 1 else { fail("Requires launchd.") }
  let listener = NSXPCListener(machServiceName: serviceID)
  let delegate = Wakes()
  listener.setConnectionCodeSigningRequirement(identity)
  listener.delegate = delegate
  listener.resume()
  withExtendedLifetime(delegate) { dispatchMain() }
}
verifyParent(parent)
let service = SMAppService.daemon(plistName: serviceID + ".plist")
var registerError: Error?
if action == "remove" {
  do { try service.unregister() } catch { fail(error.localizedDescription) }
} else if (action == "install" || action == "setup") && service.status == .notRegistered {
  // On macOS 13+, registering a LaunchDaemon commonly throws while transitioning
  // to .requiresApproval; inspect service.status before reporting the error.
  do { try service.register() } catch { registerError = error }
}
if action == "setup" {
  if service.status == .requiresApproval {
    SMAppService.openSystemSettingsLoginItems()
  } else if service.status != .enabled, let registerError {
    fail(registerError.localizedDescription)
  }
}
if action == "status" || action == "remove" || action == "setup" {
  switch service.status {
  case .enabled: print("ready")
  case .requiresApproval: print("approval")
  case .notRegistered: print("absent")
  default: print("unsupported")
  }
  exit(0)
}
guard ["install", "ensure", "cancel", "cancel-setup"].contains(action) else {
  fail("Unknown operation.")
}
guard args.count == 4, let at = Int64(args[3]) else { fail("Missing wake time.") }
let status = service.status
guard status == .enabled else {
  if status == .requiresApproval {
    if action == "install" || action == "cancel-setup" {
      SMAppService.openSystemSettingsLoginItems()
    }
    fail("Allow Patchbay in System Settings → Login Items, then retry.")
  }
  if let registerError { fail(registerError.localizedDescription) }
  if status == .notRegistered {
    fail("Wake helper is not registered. Retry to set it up.")
  }
  fail("Wake helper is unavailable.")
}
let connection = NSXPCConnection(machServiceName: serviceID, options: .privileged)
connection.setCodeSigningRequirement(identity)
connection.remoteObjectInterface = NSXPCInterface(with: WakeService.self)
connection.resume()
guard
  let proxy = connection.remoteObjectProxyWithErrorHandler({ fail($0.localizedDescription) })
    as? WakeService
else { fail("Wake helper unavailable.") }
let schedule = action == "install" || action == "ensure"
proxy.change(args[2], at: at, schedule: schedule) { error in
  if !error.isEmpty { fail(error) }
  exit(0)
}
DispatchQueue.global().asyncAfter(deadline: .now() + 10) { fail("Wake helper timed out.") }
dispatchMain()
