/**
 * In-memory Store-and-Forward (DTN) queue for partitioned mesh nodes.
 */
class StoreAndForwardQueue {
  constructor() {
    this.queue = []; // array of { id, clientId, senderId, receiverId, type, content, locationTag, zone, carriers: Set, createdAt }
  }

  enqueue(message, initialCarrierId) {
    // Prevent duplicate enqueues
    if (this.queue.some(msg => msg.clientId === message.clientId || msg.id === message.id)) {
      return;
    }

    const carriers = new Set();
    if (initialCarrierId) {
      carriers.add(initialCarrierId);
    }

    this.queue.push({
      id: message.id || message.clientId || Math.random().toString(36).substr(2, 9),
      clientId: message.clientId,
      senderId: message.senderId,
      receiverId: message.receiverId,
      type: message.type || 'direct',
      content: message.content,
      locationTag: message.locationTag,
      zone: message.zone,
      carriers,
      createdAt: message.createdAt || Date.now()
    });
  }

  // Called when a node moves or reconnects
  // activeNodes: Map of socketId -> nodeData
  // io: Socket.io instance to emit delivery events
  checkAndForward(activeNodes, io, getRouteFunc, deliverFunc) {
    const delivered = [];

    // Loop through queued messages
    for (const msg of this.queue) {
      // 1. If receiver is online and connected, check if any carrier can reach them
      // Or if any online node can route to the receiver
      const receiverNode = Array.from(activeNodes.values()).find(n => n.deviceId === msg.receiverId);
      
      if (receiverNode) {
        // Find if there is a path from any of the current carriers to the receiver
        let pathFound = null;
        let startingCarrier = null;

        for (const carrierId of msg.carriers) {
          const carrierNode = Array.from(activeNodes.values()).find(n => n.deviceId === carrierId);
          if (!carrierNode) continue;

          // Check route path from carrier to receiver
          const route = getRouteFunc(carrierNode.deviceId, receiverNode.deviceId, activeNodes, msg.type === 'sos');
          if (route) {
            pathFound = route;
            startingCarrier = carrierId;
            break;
          }
        }

        if (pathFound) {
          // Deliver message via this path!
          deliverFunc(msg, pathFound, io);
          delivered.push(msg.id);
          continue;
        }
      }

      // 2. Epidemic Propagation: If message not delivered, copy it to nodes that are within range
      // of any current carrier. This simulates physical node-to-node proximity forwarding.
      const newCarriers = new Set(msg.carriers);
      for (const carrierId of msg.carriers) {
        const carrierNode = Array.from(activeNodes.values()).find(n => n.deviceId === carrierId);
        if (!carrierNode) continue;

        for (const targetNode of activeNodes.values()) {
          if (newCarriers.has(targetNode.deviceId)) continue;

          // If target is within range (300m) of carrier, they receive a copy of the packet
          const route = getRouteFunc(carrierNode.deviceId, targetNode.deviceId, activeNodes, msg.type === 'sos');
          if (route && route.length === 2) { // direct single-hop contact
            // If target battery < 20% and not SOS, they decline to carry/relay
            if (targetNode.batteryLevel < 20 && msg.type !== 'sos') {
              continue;
            }

            newCarriers.add(targetNode.deviceId);
            io.emit('packet_propagated', {
              messageId: msg.id,
              fromNode: carrierNode.deviceId,
              toNode: targetNode.deviceId,
              carriersCount: newCarriers.size
            });
          }
        }
      }
      msg.carriers = newCarriers;
    }

    // Remove delivered messages from queue
    this.queue = this.queue.filter(msg => !delivered.includes(msg.id));
  }

  getQueue() {
    return this.queue.map(q => ({
      ...q,
      carriers: Array.from(q.carriers)
    }));
  }
}

module.exports = new StoreAndForwardQueue();
