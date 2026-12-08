// hku-bootstrap.groovy — provision the Jenkins controller of the independent
// DEV/UAT/PROD lab, without a human clicking through the setup wizard.
//
// It runs ONCE, on the very first boot, from the image's reference
// directory. The controller is reachable on the LAN at
// 192.168.147.110:8081, so it must come up already locked down:
//
//   * the security realm has SIGNUP DISABLED. The stock realm allows an
//     anonymous visitor to create an account, which would hand that
//     visitor full control of the pipeline.
//
//   * the authorisation strategy gives full control to a logged-in user
//     and nothing at all to an anonymous one.
//
//   * the admin account exists, with a password that is generated on the
//     HOST and handed in through the environment. The password is never
//     written into the image and never travels through Git.
//
// The API token is NOT created here. It is created afterwards from the
// host, over the REST API, with the admin password — the REST endpoint
// for it (…/descriptorByName/jenkins.security.ApiTokenProperty/
// generateNewToken) is stable across Jenkins versions, whereas the token
// API inside Groovy is not. The token is written to
// /var/jenkins_home/admin-token.txt, mode 0600.

import jenkins.model.Jenkins
import hudson.model.User
import hudson.security.HudsonPrivateSecurityRealm
import hudson.security.FullControlOnceLoggedInAuthorizationStrategy

def log = { String message -> println("[hku-bootstrap] ${message}") }

def adminUser = System.getenv('JENKINS_ADMIN_USER') ?: 'admin'
def adminPassword = System.getenv('JENKINS_ADMIN_PASSWORD')

if (!adminPassword) {
    log('ERROR: JENKINS_ADMIN_PASSWORD is not set — refusing to create an account with no password.')
    return
}

def jenkins = Jenkins.get()

// ---- 1. The security realm ------------------------------------------------
def realm = new HudsonPrivateSecurityRealm(false, false, null)
jenkins.setSecurityRealm(realm)
log('security realm: HudsonPrivateSecurityRealm, signup disabled')

// ---- 2. The authorisation strategy ---------------------------------------
//
// The setter is setAllowAnonymousRead(false) — NOT setDenyAnonymousReadAccess.
//
// Jenkins renamed this: the old setDenyAnonymousReadAccess(Boolean) lived on
// AuthorizationStrategy and was removed. What is left on
// FullControlOnceLoggedInAuthorizationStrategy in 2.568.3 is
//
//     public void setAllowAnonymousRead(boolean)
//
// so "deny anonymous read" is expressed as "allow anonymous read: false".
// Calling the old name throws MissingMethodException and the bootstrap dies
// half-way, which leaves the controller running with a security realm and no
// authorisation strategy at all — the worst of both worlds.
def strategy = new FullControlOnceLoggedInAuthorizationStrategy()
strategy.setAllowAnonymousRead(false)
jenkins.setAuthorizationStrategy(strategy)
log('authorisation: full control once logged in, anonymous access denied')

jenkins.save()

// ---- 3. The admin account -------------------------------------------------
def existing = User.getById(adminUser, false)
if (existing != null) {
    log("the account '${adminUser}' already exists — the password is left alone")
} else {
    boolean created = false
    try {
        realm.createAccount(adminUser, adminPassword)
        created = true
        log("the account '${adminUser}' was created")
    } catch (NoSuchMethodException e) {
        // createAccount was removed from the realm. The replacement takes a
        // context map and returns the UserDetails.
        log('createAccount is gone — using createAccount2 instead')
        try {
            realm.createAccount2(adminUser, adminPassword, [:])
            created = true
            log("the account '${adminUser}' was created")
        } catch (Throwable t2) {
            log("ERROR: createAccount2 failed: ${t2}")
        }
    } catch (Throwable t) {
        log("ERROR: createAccount failed: ${t}")
    }
    if (!created) {
        log('ERROR: the admin account was not created — the controller will stay locked.')
    }
}

// ---- 4. A marker, so the host script can prove the bootstrap ran ---------
new File('/var/jenkins_home/.hku-bootstrap.done').text = "admin=${adminUser}\n"
log('done')
